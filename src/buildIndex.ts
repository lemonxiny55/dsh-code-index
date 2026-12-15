/** Build a RepoIndex for a workspace: scan -> extract -> persist. */

import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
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
import type { IndexOptions, IndexedFile, RepoIndex, SymbolInfo } from './types.js'
import { REPO_INDEX_SCHEMA_VERSION } from './types.js'

/**
 * Full build: scan + extract every supported file. Existing per-file
 * extraction is reused when `previous` holds an identical mtime for the
 * same rel path (incremental refresh), so touched files alone re-parse.
 */
export async function buildIndex(
  root: string,
  options: IndexOptions = {},
  previous: RepoIndex | null = null,
  forcePaths: ReadonlySet<string> = new Set(),
): Promise<RepoIndex> {
  // Public callers may supply a previous index directly, bypassing loadIndex.
  // Never reuse extraction from an incompatible cache generation.
  if (previous?.schemaVersion !== REPO_INDEX_SCHEMA_VERSION) previous = null
  const { files: scanned, configFiles } = await scanRepoWithConfigs(root, options)
  const resolution = await loadResolutionConfig(root, configFiles, previous?.resolution, forcePaths, scanned)

  // Index stale/current state from the previous run by rel path.
  const prevByPath = new Map((previous?.files ?? []).map((f) => [f.path, f]))
  const prevMtime = new Map((previous?.files ?? []).map((f) => [f.path, f.mtimeMs]))

  const files: IndexedFile[] = []
  const BATCH = 8
  for (let i = 0; i < scanned.length; i += BATCH) {
    const batch = scanned.slice(i, i + BATCH)
    const rows = await Promise.all(
      batch.map(async (f) => {
        const lang = languageForFile(f.abs)
        if (!lang) return null
        const cached = prevByPath.get(f.rel)
        if (
          cached &&
          prevMtime.get(f.rel) === f.mtimeMs &&
          cached.lang === lang &&
          cached.diagnostic?.status !== 'failed' &&
          !forcePaths.has(f.rel) &&
          !forcePaths.has('*')
        ) {
          return {
            ...cached,
            mtimeMs: f.mtimeMs,
            symbols: cached.symbols.map((symbol) => ({ ...symbol, file: f.rel })),
          }
        }
        let code: string
        try {
          code = await readFile(f.abs, 'utf8')
        } catch {
          return { path: f.rel, lang, mtimeMs: f.mtimeMs, symbols: [], imports: [], importDetails: [], calls: [],
            diagnostic: { status: 'failed', errorCount: 0, missingCount: 0, issues: [], reason: 'source-unavailable' } } satisfies IndexedFile
        }
        let extracted
        try { extracted = await extractAll(code, lang, f.rel) }
        catch {
          return { path: f.rel, lang, mtimeMs: f.mtimeMs, symbols: [], imports: [], importDetails: [], calls: [],
            diagnostic: { status: 'failed', errorCount: 0, missingCount: 0, issues: [], reason: 'parser-failed' } } satisfies IndexedFile
        }
        const { symbols, imports, importDetails, calls, diagnostic } = extracted
        // Backfill the repo-relative path: the extractor is file-agnostic and
        // leaves SymbolInfo.file empty, but search/render depend on it.
        return {
          path: f.rel,
          lang,
          mtimeMs: f.mtimeMs,
          symbols: symbols.map((s) => ({ ...s, file: f.rel })),
          imports,
          importDetails,
          calls,
          diagnostic,
        } satisfies IndexedFile
      }),
    )
    for (const f of rows) {
      if (f) files.push(f)
    }
  }

  return {
    schemaVersion: REPO_INDEX_SCHEMA_VERSION,
    root,
    generatedAt: Date.now(),
    files,
    excludedDirs: [...DEFAULT_EXCLUDED_DIRS, ...(options.excludeDirs ?? [])],
    ...(resolution ? { resolution } : {}),
  }
}

/** Convenience wrapper: evolve an on-disk cache if `root` exists. */
export async function buildIndexWithCache(
  root: string,
  options: IndexOptions = {},
  cacheDir?: string,
  forcePaths: ReadonlySet<string> = new Set(),
): Promise<RepoIndex> {
  const cachePath = defaultCachePath(root, cacheDir)
  let prev = await loadIndex(cachePath)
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
  const reusable = prev && cacheKeyForRoot(prev.root) === cacheKeyForRoot(root) ? prev : null
  const fresh = await buildIndex(root, options, reusable, forcePaths)
  if (prev && indexesEqual(prev, fresh)) {
    if (loadedLegacy) await saveIndex(cachePath, fresh)
    return loadedLegacy ? fresh : prev
  }
  await saveIndex(cachePath, fresh)
  return fresh
}

function indexesEqual(left: RepoIndex, right: RepoIndex): boolean {
  if (left.schemaVersion !== right.schemaVersion) return false
  if (cacheKeyForRoot(left.root) !== cacheKeyForRoot(right.root)) return false
  if (left.files.length !== right.files.length) return false
  if (left.excludedDirs.length !== right.excludedDirs.length) return false
  if (left.excludedDirs.some((value, index) => value !== right.excludedDirs[index])) return false
  if (JSON.stringify(left.resolution ?? null) !== JSON.stringify(right.resolution ?? null)) return false

  return left.files.every((file, fileIndex) => {
    const other = right.files[fileIndex]
    if (!other || file.path !== other.path || file.lang !== other.lang || file.mtimeMs !== other.mtimeMs) {
      return false
    }
    if (file.symbols.length !== other.symbols.length) return false
    if (JSON.stringify(file.diagnostic) !== JSON.stringify(other.diagnostic)) return false
    if (!callsEqual(file.calls, other.calls)) return false
    if (!importsEqual(file.importDetails, other.importDetails)) return false
    return file.symbols.every((symbol, symbolIndex) => {
      const candidate = other.symbols[symbolIndex]
      return candidate !== undefined
        && symbol.id === candidate.id
        && symbol.name === candidate.name
        && symbol.kind === candidate.kind
        && symbol.file === candidate.file
        && symbol.line === candidate.line
        && symbol.endLine === candidate.endLine
        && symbol.exported === candidate.exported
        && symbol.signature === candidate.signature
        && symbol.ordinal === candidate.ordinal
        && JSON.stringify(symbol.decorators) === JSON.stringify(candidate.decorators)
        && scopesEqual(symbol.scope, candidate.scope)
    })
  })
}

function scopesEqual(left: SymbolInfo['scope'], right: SymbolInfo['scope']): boolean {
  if (left.length !== right.length) return false
  return left.every((part, index) => {
    const other = right[index]
    return other !== undefined
      && part.kind === other.kind
      && part.name === other.name
      && part.ordinal === other.ordinal
  })
}

function importsEqual(
  left: IndexedFile['importDetails'],
  right: IndexedFile['importDetails'],
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  return a.every((info, index) => {
    const other = b[index]
    if (
      !other ||
      info.specifier !== other.specifier ||
      info.line !== other.line ||
      info.kind !== other.kind ||
      info.bindings.length !== other.bindings.length
    ) {
      return false
    }
    return info.bindings.every((binding, bindingIndex) => {
      const candidate = other.bindings[bindingIndex]
      return candidate !== undefined
        && binding.imported === candidate.imported
        && binding.local === candidate.local
        && binding.kind === candidate.kind
    })
  })
}

/**
 * Calls are compared so a cache written before call-graph support is treated as
 * stale and re-persisted, instead of silently shadowing the richer fresh index.
 */
function callsEqual(left: IndexedFile['calls'], right: IndexedFile['calls']): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  return a.every((call, index) => {
    const other = b[index]
    return other !== undefined
      && call.name === other.name
      && call.line === other.line
      && call.from === other.from
      && call.fromId === other.fromId
      && call.qualifier === other.qualifier
      && call.context === other.context
  })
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
