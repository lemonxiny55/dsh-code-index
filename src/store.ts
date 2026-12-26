/** On-disk JSON cache and session/worktree registry for RepoIndex, keyed by canonical repo root. */

import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { REPO_INDEX_SCHEMA_VERSION, symbolCount, type RepoIndex } from './types.js'

/** Legacy in-repo cache directory name (retained for `storageMode: 'repo'`, migration, and ignore exclusions). */
export const CACHE_DIR_NAME = '.dsh-code-index'
export const DATA_DIR_SUBPATH = ['data', 'code-index'] as const
export const INDEXES_DIR_NAME = 'indexes'
export const REGISTRY_FILE_NAME = 'registry.json'
export const CACHE_REGISTRY_VERSION = 1 as const

const MAX_SESSIONS_PER_ENTRY = 32
const RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export type CacheStorageMode = 'dsh-data' | 'repo'

export type DshHomePathResolver = (...segments: string[]) => string

export interface CacheLocationOptions {
  storageMode?: CacheStorageMode
  cacheDir?: string
  dshHomePath?: DshHomePathResolver
}

export interface ResolvedCacheLocation {
  mode: 'dsh-data' | 'custom' | 'repo'
  /** Base data directory holding `indexes/` and `registry.json`, or null in `repo` mode. */
  dataDir: string | null
  /** Directory containing `<hash>.json` index payloads. */
  indexesDir: string
  /** Full path to this repository's `<hash>.json` index payload. */
  cachePath: string
  /** Full path to `registry.json`, or null in `repo` mode. */
  registryPath: string | null
  /** 12-char sha1 cache key hash for this root. */
  hash: string
}

export interface GitWorktreeMetadata {
  /** Canonical Git common dir shared across linked worktrees, or null when unavailable. */
  gitCommonDir: string | null
  /** True when `<root>/.git` is a file pointing to a linked worktree gitdir. */
  isWorktree: boolean
  /** Human-readable repository folder name. */
  repoName: string
}

export interface CacheSessionMetadata {
  cwd?: string
  firstSeenAt: number
  lastSeenAt: number
}

export interface CacheRegistryEntry {
  key: string
  hash: string
  canonicalRoot: string
  /** Path to the index JSON file relative to the data directory (POSIX separators). */
  indexFile: string
  git: GitWorktreeMetadata
  /** Associated DSH session IDs, ordered most-recently-seen first. */
  sessionIds: string[]
  sessions: Record<string, CacheSessionMetadata>
  createdAt: number
  lastAccessedAt: number
  lastIndexedAt: number | null
  fileCount?: number
  symbolCount?: number
}

export interface CacheRegistry {
  version: typeof CACHE_REGISTRY_VERSION
  updatedAt: number
  entries: Record<string, CacheRegistryEntry>
}

export interface RecordCacheAccessInput {
  canonicalRoot: string
  index?: RepoIndex
  sessionId?: string
  cwd?: string
  now?: number
}

export interface PruneCacheRegistryOptions {
  /** When supplied, detach any session ID not present in this active set. */
  activeSessionIds?: ReadonlySet<string>
  /** Remove entries whose `canonicalRoot` no longer exists on disk (default true). */
  removeMissingRepos?: boolean
  /** Remove entries idle longer than `maxAgeMs` (ms) with no remaining active sessions. */
  maxAgeMs?: number
  now?: number
}

export interface PruneCacheRegistryResult {
  removedHashes: string[]
  removedSessions: number
}

/** Stable root identity for cache hashing, including Windows case aliases. */
export function cacheKeyForRoot(root: string): string {
  const resolved = path.resolve(root)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/** 12-char SHA-1 cache identifier for a normalized repository root. */
export function cacheHashForRoot(root: string): string {
  return createHash('sha1').update(cacheKeyForRoot(root)).digest('hex').slice(0, 12)
}

/**
 * Resolve the default DSH user data directory for code-index (`~/.dsh/data/code-index`).
 * Prefers the host `dshHomePath` service when mounted, falling back to `DSH_HOME` then `~/.dsh`.
 */
export function resolveDefaultDataDir(dshHomePath?: DshHomePathResolver): string {
  if (typeof dshHomePath === 'function') {
    try {
      const resolved = dshHomePath(...DATA_DIR_SUBPATH)
      if (typeof resolved === 'string' && resolved.trim()) return path.resolve(resolved.trim())
    } catch {
      // Fall back cleanly if the host path service throws.
    }
  }
  const envHome = process.env.DSH_HOME?.trim()
  const dshHome = envHome ? path.resolve(envHome) : path.join(os.homedir(), '.dsh')
  return path.resolve(dshHome, ...DATA_DIR_SUBPATH)
}

/** Legacy in-repo cache directory: `<repoRoot>/.dsh-code-index`. */
export function repoCacheDir(root: string): string {
  return path.join(path.resolve(root), CACHE_DIR_NAME)
}

/** Legacy in-repo cache file: `<repoRoot>/.dsh-code-index/<hash>.json`. */
export function repoCachePath(root: string): string {
  return defaultCachePath(root, repoCacheDir(root))
}

/**
 * Resolve the effective cache storage layout for a repository root.
 * Priority: explicit `cacheDir` override > `storageMode: 'repo'` > default `dsh-data`.
 */
export function resolveCacheLocation(
  root: string,
  options: CacheLocationOptions = {},
): ResolvedCacheLocation {
  const hash = cacheHashForRoot(root)
  const customDir = options.cacheDir?.trim()
  if (customDir) {
    const dataDir = path.resolve(customDir)
    const indexesDir = path.join(dataDir, INDEXES_DIR_NAME)
    return {
      mode: 'custom',
      dataDir,
      indexesDir,
      cachePath: path.join(indexesDir, `${hash}.json`),
      registryPath: path.join(dataDir, REGISTRY_FILE_NAME),
      hash,
    }
  }
  if (options.storageMode === 'repo') {
    const indexesDir = repoCacheDir(root)
    return {
      mode: 'repo',
      dataDir: null,
      indexesDir,
      cachePath: path.join(indexesDir, `${hash}.json`),
      registryPath: null,
      hash,
    }
  }
  const dataDir = resolveDefaultDataDir(options.dshHomePath)
  const indexesDir = path.join(dataDir, INDEXES_DIR_NAME)
  return {
    mode: 'dsh-data',
    dataDir,
    indexesDir,
    cachePath: path.join(indexesDir, `${hash}.json`),
    registryPath: path.join(dataDir, REGISTRY_FILE_NAME),
    hash,
  }
}

/**
 * Default cache location: `<dshDataDir>/indexes/<hash>.json`, or `<cacheDir>/<hash>.json`
 * when an explicit `cacheDir` is supplied.
 */
export function defaultCachePath(root: string, cacheDir?: string): string {
  const dir = cacheDir ?? path.join(resolveDefaultDataDir(), INDEXES_DIR_NAME)
  return path.join(dir, `${cacheHashForRoot(root)}.json`)
}

/** Cache filename used before Windows root casing was canonicalized. */
export function legacyCachePath(root: string, cacheDir?: string): string {
  const dir = cacheDir ?? path.join(resolveDefaultDataDir(), INDEXES_DIR_NAME)
  const hash = createHash('sha1').update(root).digest('hex').slice(0, 12)
  return path.join(dir, `${hash}.json`)
}

export async function loadIndex(cachePath: string): Promise<RepoIndex | null> {
  try {
    const raw = await readFile(cachePath, 'utf8')
    const parsed = JSON.parse(raw) as RepoIndex
    if (!parsed || typeof parsed.root !== 'string' || !Array.isArray(parsed.files)) return null
    // Reject caches from an older layout instead of partially healing graph
    // data — the build path reconstructs them at the same path.
    if (parsed.schemaVersion !== REPO_INDEX_SCHEMA_VERSION) return null
    return healSymbolFiles(parsed)
  } catch {
    return null // missing or corrupt cache == no cache
  }
}

/**
 * Self-heal caches written before the per-symbol file backfill (the
 * "SymbolInfo.file is always set" invariant). Empty `file` fields are derived
 * from the containing IndexedFile path on load, so any consumer of loadIndex
 * sees consistent rows — and the next save persists the healed form.
 */
export function healSymbolFiles(index: RepoIndex): RepoIndex {
  for (const file of index.files) {
    for (const symbol of file.symbols) {
      if (!symbol.file) symbol.file = file.path
    }
  }
  return index
}

async function atomicWriteJson(targetPath: string, payload: unknown): Promise<void> {
  await mkdir(path.dirname(targetPath), { recursive: true })
  const temporaryPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporaryPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', flag: 'wx' })
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temporaryPath, targetPath)
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        if (attempt >= 4 || !code || !RETRYABLE_RENAME_CODES.has(code)) throw error
        await new Promise((resolve) => setTimeout(resolve, 15 * (attempt + 1)))
      }
    }
  } finally {
    await rm(temporaryPath, { force: true })
  }
}

export async function saveIndex(cachePath: string, index: RepoIndex): Promise<void> {
  await atomicWriteJson(cachePath, index)
}

/**
 * Inspect `<canonicalRoot>/.git` without spawning Git subprocesses to distinguish
 * primary repositories from linked worktrees and locate their shared `gitCommonDir`.
 */
export async function readGitWorktreeMetadata(canonicalRoot: string): Promise<GitWorktreeMetadata> {
  const fallbackName = path.basename(canonicalRoot) || canonicalRoot
  const gitMarker = path.join(canonicalRoot, '.git')
  try {
    const markerStat = await stat(gitMarker)
    if (markerStat.isDirectory()) {
      const common = await realpath(gitMarker).catch(() => path.resolve(gitMarker))
      return { gitCommonDir: common, isWorktree: false, repoName: fallbackName }
    }
    if (markerStat.isFile()) {
      const raw = await readFile(gitMarker, 'utf8')
      const match = /^gitdir:\s*(.+)$/im.exec(raw)
      if (!match?.[1]) return { gitCommonDir: null, isWorktree: false, repoName: fallbackName }
      const gitDir = path.resolve(canonicalRoot, match[1].trim())
      try {
        const commonRel = (await readFile(path.join(gitDir, 'commondir'), 'utf8')).trim()
        if (commonRel) {
          const rawCommon = path.resolve(gitDir, commonRel)
          const gitCommonDir = await realpath(rawCommon).catch(() => rawCommon)
          const repoName = path.basename(path.dirname(gitCommonDir)) || fallbackName
          return { gitCommonDir, isWorktree: true, repoName }
        }
      } catch {
        // Submodules or standalone gitfile pointers lack a commondir file.
      }
      const resolvedGitDir = await realpath(gitDir).catch(() => gitDir)
      return { gitCommonDir: resolvedGitDir, isWorktree: false, repoName: fallbackName }
    }
  } catch {
    // Missing or unreadable .git marker.
  }
  return { gitCommonDir: null, isWorktree: false, repoName: fallbackName }
}

function emptyRegistry(now = Date.now()): CacheRegistry {
  return { version: CACHE_REGISTRY_VERSION, updatedAt: now, entries: {} }
}

export async function loadCacheRegistry(registryPath: string): Promise<CacheRegistry> {
  try {
    const raw = await readFile(registryPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<CacheRegistry>
    if (
      !parsed ||
      parsed.version !== CACHE_REGISTRY_VERSION ||
      typeof parsed.entries !== 'object' ||
      parsed.entries === null ||
      Array.isArray(parsed.entries)
    ) {
      return emptyRegistry()
    }
    return {
      version: CACHE_REGISTRY_VERSION,
      updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.now(),
      entries: { ...parsed.entries },
    }
  } catch {
    return emptyRegistry()
  }
}

export async function saveCacheRegistry(registryPath: string, registry: CacheRegistry): Promise<void> {
  await atomicWriteJson(registryPath, registry)
}

const registryWriteQueues = new Map<string, Promise<unknown>>()

function withRegistryLock<T>(registryPath: string, fn: () => Promise<T>): Promise<T> {
  const lockKey = cacheKeyForRoot(registryPath)
  const previous = registryWriteQueues.get(lockKey) ?? Promise.resolve()
  const next = previous.then(fn)
  // The scheduling tail never rejects; only the returned operation propagates errors.
  const tail = next.then(cleanup, cleanup)
  function cleanup() {
    if (registryWriteQueues.get(lockKey) === tail) registryWriteQueues.delete(lockKey)
  }
  registryWriteQueues.set(lockKey, tail)
  return next
}

/**
 * Record repository/worktree access and optional DSH session association in `registry.json`.
 * Returns null in `repo` storage mode where no central registry is maintained.
 */
export async function recordCacheAccess(
  location: ResolvedCacheLocation,
  input: RecordCacheAccessInput,
): Promise<CacheRegistryEntry | null> {
  if (!location.registryPath || !location.dataDir) return null
  const registryPath = location.registryPath
  const dataDir = location.dataDir
  const now = input.now ?? Date.now()
  const canonicalRoot = path.normalize(path.resolve(input.canonicalRoot))
  const key = cacheKeyForRoot(canonicalRoot)
  const git = await readGitWorktreeMetadata(canonicalRoot)
  const relIndexFile = path.relative(dataDir, location.cachePath).split(path.sep).join('/')

  return withRegistryLock(registryPath, async () => {
    const registry = await loadCacheRegistry(registryPath)
    const prior = registry.entries[location.hash]
    const existing = prior && prior.key === key ? prior : undefined
    const sessions: Record<string, CacheSessionMetadata> = existing?.sessions
      ? { ...existing.sessions }
      : {}

    const sessionId = input.sessionId?.trim()
    if (sessionId) {
      const prevSession = sessions[sessionId]
      sessions[sessionId] = {
        ...(input.cwd ? { cwd: input.cwd } : prevSession?.cwd ? { cwd: prevSession.cwd } : {}),
        firstSeenAt: prevSession?.firstSeenAt ?? now,
        lastSeenAt: now,
      }
    }

    const orderedSessionIds = Object.entries(sessions)
      .sort((a, b) => b[1].lastSeenAt - a[1].lastSeenAt || a[0].localeCompare(b[0]))
      .slice(0, MAX_SESSIONS_PER_ENTRY)
      .map(([id]) => id)
    const boundedSessions: Record<string, CacheSessionMetadata> = {}
    for (const id of orderedSessionIds) boundedSessions[id] = sessions[id]!

    const entry: CacheRegistryEntry = {
      key,
      hash: location.hash,
      canonicalRoot,
      indexFile: relIndexFile,
      git,
      sessionIds: orderedSessionIds,
      sessions: boundedSessions,
      createdAt: existing?.createdAt ?? now,
      lastAccessedAt: now,
      lastIndexedAt: input.index ? input.index.generatedAt : (existing?.lastIndexedAt ?? null),
      ...(input.index
        ? { fileCount: input.index.files.length, symbolCount: symbolCount(input.index) }
        : existing?.fileCount !== undefined
          ? { fileCount: existing.fileCount, symbolCount: existing.symbolCount }
          : {}),
    }

    registry.entries[location.hash] = entry
    registry.updatedAt = now
    await saveCacheRegistry(registryPath, registry)
    return entry
  })
}

/**
 * Remove stale cache entries and detached session IDs from a centralized data directory.
 * Intended for explicit maintenance or future session/workspace GC hooks.
 */
export async function pruneCacheRegistry(
  dataDir: string,
  options: PruneCacheRegistryOptions = {},
): Promise<PruneCacheRegistryResult> {
  const resolvedDataDir = path.resolve(dataDir)
  const registryPath = path.join(resolvedDataDir, REGISTRY_FILE_NAME)
  const removeMissingRepos = options.removeMissingRepos ?? true
  const now = options.now ?? Date.now()

  return withRegistryLock(registryPath, async () => {
    const registry = await loadCacheRegistry(registryPath)
    const removedHashes: string[] = []
    let removedSessions = 0
    let dirty = false

    for (const [hash, entry] of Object.entries(registry.entries)) {
      if (options.activeSessionIds) {
        const retainedIds = entry.sessionIds.filter((id) => options.activeSessionIds!.has(id))
        if (retainedIds.length !== entry.sessionIds.length) {
          removedSessions += entry.sessionIds.length - retainedIds.length
          entry.sessionIds = retainedIds
          const nextSessions: Record<string, CacheSessionMetadata> = {}
          for (const id of retainedIds) {
            if (entry.sessions[id]) nextSessions[id] = entry.sessions[id]!
          }
          entry.sessions = nextSessions
          dirty = true
        }
      }

      let shouldRemove = false
      if (removeMissingRepos) {
        try {
          await stat(entry.canonicalRoot)
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') shouldRemove = true
        }
      }
      if (
        !shouldRemove &&
        options.maxAgeMs !== undefined &&
        now - entry.lastAccessedAt > options.maxAgeMs &&
        entry.sessionIds.length === 0
      ) {
        shouldRemove = true
      }

      if (shouldRemove) {
        delete registry.entries[hash]
        removedHashes.push(hash)
        dirty = true
        const target = path.resolve(resolvedDataDir, entry.indexFile)
        const rel = path.relative(resolvedDataDir, target)
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          await rm(target, { force: true }).catch(() => undefined)
        }
      }
    }

    if (dirty) {
      registry.updatedAt = now
      await saveCacheRegistry(registryPath, registry)
    }
    return { removedHashes, removedSessions }
  })
}
