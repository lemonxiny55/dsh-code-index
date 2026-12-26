/** Build a RepoIndex for a workspace: scan -> extract -> persist. */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sourceDigest } from './source-version.js'
import { loadResolutionConfig } from './alias.js'
import { extractAll, languageForFile } from './extract.js'
import { scanRepoWithConfigs, DEFAULT_EXCLUDED_DIRS } from './scan.js'
import {
  cacheKeyForRoot,
  defaultCachePath,
  legacyCachePath,
  loadIndex,
  repoCacheDir,
  repoCachePath,
  saveIndex,
} from './store.js'
import type { IndexOptions, IndexedFile, RepoIndex } from './types.js'
import { REPO_INDEX_SCHEMA_VERSION } from './types.js'

// Only record revisions verified by this process; persisted rows start untrusted.
const observedRevisions = new WeakMap<IndexedFile, string>()

/** Refresh a source snapshot without treating an mtime or watcher silence as proof. */
export async function buildIndex(
  root: string, options: IndexOptions = {}, previous: RepoIndex | null = null,
  forcePaths: ReadonlySet<string> = new Set(),
): Promise<RepoIndex> {
  return refreshIndex(root, options, previous, forcePaths, false)
}

async function refreshIndex(
  root: string, options: IndexOptions, previous: RepoIndex | null,
  forcePaths: ReadonlySet<string>, normalized: boolean,
): Promise<RepoIndex> {
  if (previous?.schemaVersion !== REPO_INDEX_SCHEMA_VERSION || cacheKeyForRoot(previous.root) !== cacheKeyForRoot(root)) previous = null
  const { files: scanned, configFiles } = await scanRepoWithConfigs(root, options)
  const resolution = await loadResolutionConfig(root, configFiles, previous?.resolution, forcePaths, scanned)
  const prevByPath = new Map(previous?.files.map(f => [f.path, f]))
  const files: IndexedFile[] = []
  const BATCH = 16
  for (let i = 0; i < scanned.length; i += BATCH) {
    const rows = await Promise.all(scanned.slice(i, i + BATCH).map(async f => {
      const lang = languageForFile(f.abs)
      if (!lang) return null
      const cached = prevByPath.get(f.rel)
      const canReuse = cached && cached.lang === lang && cached.diagnostic?.status !== 'failed' &&
        !forcePaths.has(f.rel) && !forcePaths.has('*')
      const needsHealing = canReuse && !normalized && cached.symbols.some(s => s.file !== f.rel)
      if (canReuse && !needsHealing && f.stableRevision && observedRevisions.get(cached) === f.stableRevision) {
        return cached
      }
      let bytes: Buffer
      try { bytes = await readFile(f.abs) }
      catch { return failed('source-unavailable') }
      const digest = sourceDigest(bytes)
      if (canReuse && cached.sourceDigest === digest) {
        // Public direct callers may supply old records whose SymbolInfo.file needs backfilling.
        const same = !needsHealing && cached.mtimeMs === f.mtimeMs ? cached : { ...cached, mtimeMs: f.mtimeMs,
          ...(needsHealing ? { symbols: cached.symbols.map(s => ({ ...s, file: f.rel })) } : {}) }
        if (f.stableRevision) observedRevisions.set(same, f.stableRevision)
        return same
      }
      try {
        const result = await extractAll(bytes.toString('utf8'), lang, f.rel)
        const row = { ...result, path: f.rel, mtimeMs: f.mtimeMs, lang, sourceDigest: digest,
          symbols: result.symbols.map(s => ({ ...s, file: f.rel })) }
        // A forced parse can legitimately produce the identical result. Only compare a
        // row we actually re-parsed, never every symbol on the normal hot path.
        const stable = cached?.sourceDigest === digest && isDeepStrictEqual(cached, row) ? cached : row
        if (f.stableRevision) observedRevisions.set(stable, f.stableRevision)
        return stable
      } catch { return failed('parser-failed') }

      function failed(reason: 'source-unavailable' | 'parser-failed'): IndexedFile {
        return { path: f.rel, mtimeMs: f.mtimeMs, lang: lang!, symbols: [], calls: [], imports: [], importDetails: [],
          diagnostic: { status: 'failed', errorCount: 0, missingCount: 0, issues: [], reason } }
      }
    }))
    for (const file of rows) if (file) files.push(file)
  }
  const excludedDirs = [...DEFAULT_EXCLUDED_DIRS, ...(options.excludeDirs ?? [])]
  if (previous && previous.resolution === resolution && previous.files.length === files.length &&
      files.every((f, i) => f === previous.files[i]) && excludedDirs.length === previous.excludedDirs.length &&
      excludedDirs.every((s, i) => s === previous.excludedDirs[i])) return previous
  return { schemaVersion: REPO_INDEX_SCHEMA_VERSION, root, generatedAt: Date.now(), files, excludedDirs,
    ...(resolution ? { resolution } : {}) }
}

/** Convenience wrapper: evolve an on-disk cache if `root` exists. */
export async function buildIndexWithCache(
  root: string,
  options: IndexOptions = {},
  cacheDir?: string,
  forcePaths: ReadonlySet<string> = new Set(),
  memorySnapshot?: RepoIndex | null,
): Promise<RepoIndex> {
  const cachePath = defaultCachePath(root, cacheDir)
  let prev = memorySnapshot ?? await loadIndex(cachePath)
  let loadedLegacy = false
  if (!prev) {
    const oldPath = legacyCachePath(root, cacheDir)
    if (oldPath !== cachePath) {
      prev = await loadIndex(oldPath)
      loadedLegacy = prev !== null
    }
  }
  // One-time non-destructive migration from a legacy in-repo `.dsh-code-index/`
  // cache when writing into centralized/custom storage. New writes always target `cachePath`.
  if (!prev) {
    const inRepoDir = repoCacheDir(root)
    if (cacheKeyForRoot(path.dirname(cachePath)) !== cacheKeyForRoot(inRepoDir)) {
      for (const candidate of [repoCachePath(root), legacyCachePath(root, inRepoDir)]) {
        if (candidate === cachePath) continue
        prev = await loadIndex(candidate)
        if (prev) {
          loadedLegacy = true
          break
        }
      }
    }
  }
  const fresh = await refreshIndex(root, options, prev, forcePaths, true)
  if (fresh !== prev || loadedLegacy || (memorySnapshot && !(await stat(cachePath).catch(() => null))?.isFile())) {
    await saveIndex(cachePath, fresh)
  }
  return fresh
}

/**
 * Locate the git repo root for a path by walking up to the nearest `.git`
 * directory. Bounded walk (max `maxLevels` levels); returns `null` when no
 * repo marker is found — callers must NOT index an untagged directory
 * (the fs root is the classic footgun: indexing `C:\` by accident).
 */
export async function findRepoRoot(startDir: string, maxLevels = 12): Promise<string | null> {
  let dir = path.resolve(startDir)
  for (let level = 0; level < maxLevels; level++) {
    try {
      // stat() accepts BOTH a `.git` directory (normal repos) and a `.git`
      // file (worktrees / submodules) — readFile only handled the file form.
      await stat(path.join(dir, '.git'))
      return dir
    } catch {
      // not a repo here — keep walking
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
  return null
}
