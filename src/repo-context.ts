import { realpath } from 'node:fs/promises'
import type { Stats } from 'node:fs'
import path from 'node:path'
import chokidar, { type FSWatcher } from 'chokidar'
import { isResolutionConfigPath } from './alias.js'
import { buildIndexWithCache } from './buildIndex.js'
import { DEFAULT_EXCLUDED_DIRS, isGitIgnoredPath, SUPPORTED_EXTS, type GitIgnoreMatcherCache } from './scan.js'
import {
  cacheKeyForRoot,
  recordCacheAccess,
  resolveCacheLocation,
  type ResolvedCacheLocation,
} from './store.js'
import type { IndexOptions, RepoIndex } from './types.js'

export interface RepoSessionRef {
  sessionId?: string
  cwd?: string
}

export interface RepoContext {
  readonly root: string
  index: RepoIndex | null
  lastCacheLocation: ResolvedCacheLocation | null
  lastRefreshAt: number
  readonly dirtyFiles: Set<string>
  readonly ignoreMatcherCache: GitIgnoreMatcherCache
  watcher: FSWatcher | null
  debounceTimer: ReturnType<typeof setTimeout> | null
  refresh: Promise<RepoIndex> | null
  disposed: boolean
  generation: number
  lastUsedAt: number
}

export interface RepoContextManagerOptions {
  indexOptions: () => IndexOptions
  resolveCacheLocation?: (root: string) => ResolvedCacheLocation
  watch?: boolean
  debounceMs?: number
  maxContexts?: number
  onRefresh?: (root: string, index: RepoIndex) => void
}

function ignoredRelativePath(rel: string, options: IndexOptions): boolean {
  const components = rel.split(/[\\/]+/).filter(Boolean)
  const excluded = new Set([...DEFAULT_EXCLUDED_DIRS, ...(options.excludeDirs ?? [])])
  return components.some((component) => excluded.has(component))
}

export async function canonicalRepoRoot(root: string): Promise<string> {
  const resolved = await realpath(path.resolve(root))
  return path.normalize(resolved)
}

/** A managed snapshot is shared with derived indexes. Freeze only new plain data:
 * unchanged rows are already frozen by the previous publication. */
function freezeSnapshot(value: unknown): void {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return
  for (const child of Object.values(value)) freezeSnapshot(child)
  Object.freeze(value)
}

/**
 * Bounded per-worktree context cache. Each read verifies repository content; only changed or explicitly dirty files re-parse.
 */
export class RepoContextManager {
  private readonly contexts = new Map<string, RepoContext>()
  private readonly options: Required<Omit<RepoContextManagerOptions, 'onRefresh'>> &
    Pick<RepoContextManagerOptions, 'onRefresh'>
  private disposed = false
  private shutdown?: Promise<void>
  private closing = new Set<Promise<void>>()
  private watcherExclusions: string

  constructor(options: RepoContextManagerOptions) {
    this.watcherExclusions = JSON.stringify(options.indexOptions().excludeDirs ?? [])
    this.options = {
      indexOptions: options.indexOptions,
      resolveCacheLocation: options.resolveCacheLocation ?? ((repoRoot) => resolveCacheLocation(repoRoot)),
      watch: options.watch ?? true,
      debounceMs: Math.max(20, options.debounceMs ?? 120),
      maxContexts: Math.max(1, options.maxContexts ?? 4),
      onRefresh: options.onRefresh,
    }
  }

  async get(root: string, force = false, session?: RepoSessionRef): Promise<RepoIndex> {
    if (this.disposed) throw new Error('repo context manager is disposed')
    const canonical = await canonicalRepoRoot(root)
    // dispose() can complete while realpath is pending, before a context exists.
    if (this.disposed) throw new Error('repo context manager is disposed')
    const key = cacheKeyForRoot(canonical)
    let context = this.contexts.get(key)
    if (!context) {
      context = {
        root: canonical,
        index: null,
        lastCacheLocation: null,
        lastRefreshAt: 0,
        dirtyFiles: new Set(),
        ignoreMatcherCache: new Map(),
        watcher: null,
        debounceTimer: null,
        refresh: null,
        disposed: false,
        generation: 0,
        lastUsedAt: Date.now(),
      }
      this.contexts.set(key, context)
      this.attachWatcher(context)
      this.evictInactive()
    } else {
      this.contexts.delete(key)
      this.contexts.set(key, context)
      context.lastUsedAt = Date.now()
    }
    let index = await this.refresh(context, force, false)
    // A filesystem event can arrive while the first refresh is in flight.
    // Drain its dirty set before returning so the requesting tool sees it.
    while (!context.disposed && context.dirtyFiles.size > 0) {
      if (context.refresh) index = await context.refresh
      else index = await this.refresh(context, false, false)
    }
    if (this.disposed) throw new Error('repo context manager is disposed')
    const location = context.lastCacheLocation ?? this.options.resolveCacheLocation(context.root)
    await recordCacheAccess(location, {
      canonicalRoot: context.root,
      index,
      sessionId: session?.sessionId,
      cwd: session?.cwd,
    }).catch(() => null)
    return index
  }

  getContext(root: string): RepoContext | undefined {
    const key = cacheKeyForRoot(path.resolve(root))
    return this.contexts.get(key)
  }

  dispose(): Promise<void> {
    if (this.shutdown) return this.shutdown
    this.disposed = true
    const contexts = [...this.contexts.values()]
    this.contexts.clear()
    // Evicted contexts have already left the LRU but can still own a parser refresh.
    this.shutdown = Promise.all([...this.closing, ...contexts.map(context => this.disposeContext(context))]).then(() => {})
    return this.shutdown
  }

  private closeInBackground(work: Promise<void>): void {
    const closing = work.catch(error => {
      console.warn('[dsh-code-index] watcher cleanup failed:', error)
    })
    this.closing.add(closing)
    void closing.then(() => this.closing.delete(closing))
  }

  reconfigure(options: { watch?: boolean; debounceMs?: number }): void {
    if (this.disposed) return
    if (options.debounceMs !== undefined) this.options.debounceMs = Math.max(20, options.debounceMs)
    const exclusions = JSON.stringify(this.options.indexOptions().excludeDirs ?? [])
    const watch = options.watch ?? this.options.watch
    if (watch === this.options.watch && exclusions === this.watcherExclusions) return
    this.options.watch = watch
    this.watcherExclusions = exclusions
    for (const context of this.contexts.values()) {
      if (context.debounceTimer) clearTimeout(context.debounceTimer)
      context.debounceTimer = null
      const watcher = context.watcher
      context.watcher = null
      if (watcher) this.closeInBackground(watcher.close())
      if (watch) this.attachWatcher(context)
    }
  }

  private async refresh(
    context: RepoContext,
    force = false,
    recordBackground = true,
  ): Promise<RepoIndex> {
    if (context.refresh) {
      const index = await context.refresh
      return force && !context.disposed ? this.refresh(context, true, recordBackground) : index
    }
    const generation = context.generation
    const dirty = force ? new Set(['*']) : new Set(context.dirtyFiles)
    context.dirtyFiles.clear()
    const location = this.options.resolveCacheLocation(context.root)
    const options = this.options.indexOptions()
    const exclusions = JSON.stringify(options.excludeDirs ?? [])
    const previous = context.lastCacheLocation?.cachePath === location.cachePath ? context.index : null
    const promise = buildIndexWithCache(context.root, options, location.indexesDir, dirty, previous)
      .then((index) => {
        freezeSnapshot(index)
        if (!context.disposed && context.generation === generation) {
          // If a read raced a storage/scope change, finish that old write but do not publish it.
          if (this.options.resolveCacheLocation(context.root).cachePath !== location.cachePath ||
              JSON.stringify(this.options.indexOptions().excludeDirs ?? []) !== exclusions) {
            context.dirtyFiles.add('') // re-observe scope, without forcing unchanged files through the parser
            return index
          }
          context.index = index
          context.lastCacheLocation = location
          context.lastRefreshAt = Date.now()
          if (recordBackground && location.registryPath) {
            void recordCacheAccess(location, { canonicalRoot: context.root, index }).catch(() => null)
          }
          this.options.onRefresh?.(context.root, index)
        }
        return index
      })
      .finally(() => {
        if (context.refresh === promise) context.refresh = null
        if (!context.disposed && context.dirtyFiles.size > 0) this.scheduleRefresh(context)
      })
    context.refresh = promise
    return promise
  }

  private attachWatcher(context: RepoContext): void {
    if (!this.options.watch) return
    const options = this.options.indexOptions()
    const ignored = (absolute: string, stats?: Stats): boolean => {
      const rel = path.relative(context.root, absolute)
      return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
        || ignoredRelativePath(rel, options)
        // Chokidar probes once before stat and again with the entry type.
        // Wait for that type so a !dir/ whitelist cannot be pruned as a file.
        || (stats !== undefined && isGitIgnoredPath(context.root, rel, context.ignoreMatcherCache, stats.isDirectory()))
    }
    const watcher = chokidar.watch(context.root, {
      ignored,
      ignoreInitial: true,
      persistent: true,
      awaitWriteFinish: { stabilityThreshold: 60, pollInterval: 20 },
      followSymlinks: false,
    })
    context.watcher = watcher
    watcher.on('all', (event, absolute) => {
      if (context.disposed || context.watcher !== watcher || !['add', 'change', 'unlink'].includes(event)) return
      const rel = path.relative(context.root, absolute).split(path.sep).join('/')
      if (!rel || ignoredRelativePath(rel, this.options.indexOptions())
        || isGitIgnoredPath(context.root, rel, context.ignoreMatcherCache)) return
      if (
        path.posix.basename(rel) !== '.gitignore' &&
        !SUPPORTED_EXTS.has(path.extname(rel).toLowerCase()) &&
        !isResolutionConfigPath(rel, context.index?.resolution?.configFiles)
      ) return
      context.dirtyFiles.add(rel)
      this.scheduleRefresh(context)
    })
    watcher.on('error', (error) => {
      if (!context.disposed) console.warn(`[dsh-code-index] watcher failed for ${context.root}: ${String(error)}`)
    })
  }

  private scheduleRefresh(context: RepoContext): void {
    if (context.disposed || this.disposed) return
    if (context.debounceTimer) clearTimeout(context.debounceTimer)
    context.debounceTimer = setTimeout(() => {
      context.debounceTimer = null
      void this.refresh(context).catch((error: unknown) => {
        if (!context.disposed) console.warn(`[dsh-code-index] refresh failed for ${context.root}: ${String(error)}`)
      })
    }, this.options.debounceMs)
  }

  private evictInactive(): void {
    while (this.contexts.size > this.options.maxContexts) {
      const oldest = this.contexts.entries().next().value as [string, RepoContext] | undefined
      if (!oldest) return
      this.contexts.delete(oldest[0])
      this.closeInBackground(this.disposeContext(oldest[1]))
    }
  }

  private async disposeContext(context: RepoContext): Promise<void> {
    context.disposed = true
    context.generation++
    if (context.debounceTimer) clearTimeout(context.debounceTimer)
    context.debounceTimer = null
    const watcher = context.watcher
    context.watcher = null
    try { await watcher?.close() } finally { await context.refresh?.catch(() => undefined) }
    context.dirtyFiles.clear()
    context.ignoreMatcherCache.clear()
    context.index = null
  }
}
