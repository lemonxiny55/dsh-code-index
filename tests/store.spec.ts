import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { buildIndexWithCache } from '../src/buildIndex.js'
import {
  CACHE_DIR_NAME,
  cacheKeyForRoot,
  defaultCachePath,
  healSymbolFiles,
  loadCacheRegistry,
  loadIndex,
  pruneCacheRegistry,
  readGitWorktreeMetadata,
  recordCacheAccess,
  repoCachePath,
  resolveCacheLocation,
  resolveDefaultDataDir,
  saveIndex,
} from '../src/store.js'
import { REPO_INDEX_SCHEMA_VERSION, type RepoIndex } from '../src/types.js'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-code-index-store-'))
  dirs.push(dir)
  return dir
}

describe('index persistence', () => {
  // Casing canonicalization is a win32 branch in cacheKeyForRoot; the
  // hardcoded C:\ fixtures only collapse there.
  it.skipIf(process.platform !== 'win32')('uses one cache key for Windows path casing aliases', () => {
    expect(cacheKeyForRoot('C:\\Repo')).toBe(cacheKeyForRoot('c:\\repo'))
  })

  it('migrates the legacy case-sensitive cache filename', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    const sourcePath = path.join(root, 'src', 'index.ts')
    await writeFile(sourcePath, 'export const value = 1\n')
    const sourceStat = await stat(sourcePath)
    const cacheDir = path.join(root, 'cache')
    const legacyHash = createHash('sha1').update(root).digest('hex').slice(0, 12)
    const legacyPath = path.join(cacheDir, `${legacyHash}.json`)
    const legacy: RepoIndex = {
      schemaVersion: REPO_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: 123,
      excludedDirs: [],
      files: [{
        path: 'src/index.ts',
        lang: 'typescript',
        mtimeMs: sourceStat.mtimeMs,
        sourceDigest: createHash('sha256').update(await readFile(sourcePath)).digest('hex'),
        symbols: [{ id: 'sym:v1:src/index.ts#owner:legacyOnly@1', name: 'legacyOnly', kind: 'variable', file: '', line: 1, endLine: 1, exported: true, signature: 'legacyOnly', scope: [], ordinal: 1 }],
      }],
    }
    await saveIndex(legacyPath, legacy)
    const migrated = await buildIndexWithCache(root, {}, cacheDir)
    expect(migrated.files[0].symbols[0]).toMatchObject({ name: 'legacyOnly', file: 'src/index.ts' })
    expect(await loadIndex(defaultCachePath(root, cacheDir))).toEqual(migrated)
  })

  it('reuses a Windows cache across root casing aliases', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 1\n')
    const cacheDir = path.join(root, 'cache')
    const cachePath = defaultCachePath(root, cacheDir)
    await buildIndexWithCache(root, {}, cacheDir)
    const first = await stat(cachePath)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await buildIndexWithCache(root.toLowerCase(), {}, cacheDir)
    const second = await stat(cachePath)
    expect(second.mtimeMs).toBe(first.mtimeMs)
  })

  it('does not rewrite an unchanged cache', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 1\n')
    const cachePath = defaultCachePath(root)
    await buildIndexWithCache(root)
    const first = await stat(cachePath)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await buildIndexWithCache(root)
    const second = await stat(cachePath)
    expect(second.mtimeMs).toBe(first.mtimeMs)
  })

  it('self-heals stale empty symbol.file fields on load', async () => {
    const root = await tempDir()
    const cachePath = defaultCachePath(root)
    const stale = (): RepoIndex => ({
      schemaVersion: REPO_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: 123,
      excludedDirs: [],
      files: [
        {
          path: 'src/a.ts',
          lang: 'typescript',
          mtimeMs: 1,
          symbols: [
            { id: 'sym:v1:src/a.ts#function:legacyEmpty@1', name: 'legacyEmpty', kind: 'function', file: '', line: 1, endLine: 1, exported: true, signature: '', scope: [], ordinal: 1 },
            { id: 'sym:v1:src/a.ts#owner:alreadySet@1', name: 'alreadySet', kind: 'variable', file: 'src/a.ts', line: 2, endLine: 2, exported: false, signature: '', scope: [], ordinal: 1 },
          ],
        },
      ],
    })
    await saveIndex(cachePath, stale())
    const loaded = (await loadIndex(cachePath))!
    expect(loaded.files[0].symbols.map((s) => s.file)).toEqual(['src/a.ts', 'src/a.ts'])

    // Pure helper behaves identically and returns the mutated index.
    const healed = healSymbolFiles(stale())
    expect(healed.files[0].symbols.every((s) => s.file === 'src/a.ts')).toBe(true)
  })

  it('returns null for a corrupt cache', async () => {
    const root = await tempDir()
    const cachePath = path.join(root, 'broken.json')
    await writeFile(cachePath, '{ not json', 'utf8')
    expect(await loadIndex(cachePath)).toBeNull()
  })

  it('replaces cache contents with valid json', async () => {
    const root = await tempDir()
    const cacheDir = path.join(root, 'cache')
    const cachePath = defaultCachePath(root, cacheDir)
    const value: RepoIndex = {
      schemaVersion: REPO_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: 123,
      files: [],
      excludedDirs: [],
    }
    await saveIndex(cachePath, { ...value, generatedAt: 1 })
    await saveIndex(cachePath, value)
    expect(await loadIndex(cachePath)).toEqual(value)
    const raw = await readFile(cachePath, 'utf8')
    expect(() => JSON.parse(raw)).not.toThrow()
    expect(await readdir(path.dirname(cachePath))).toEqual([path.basename(cachePath)])
  })

  it('rejects a cache written with an older schema version', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src', 'index.ts'), 'export const value = 1\n')
    const cachePath = defaultCachePath(root)
    await mkdir(path.dirname(cachePath), { recursive: true })
    const old = {
      schemaVersion: 1,
      root,
      generatedAt: 1,
      excludedDirs: [],
      files: [],
    }
    await writeFile(cachePath, JSON.stringify(old), 'utf8')
    expect(await loadIndex(cachePath)).toBeNull()
    const rebuilt = await buildIndexWithCache(root)
    expect(rebuilt.schemaVersion).toBe(REPO_INDEX_SCHEMA_VERSION)
    expect(rebuilt.files).toHaveLength(1)
  })

  it('re-parses cached .tsx files automatically when their mapped language changes from typescript to tsx', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    const tsxPath = path.join(root, 'src', 'App.tsx')
    await writeFile(
      tsxPath,
      'export function AccountWorkspace() { return <main><h1>Ready</h1></main> }\n',
    )
    const sourceStat = await stat(tsxPath)
    const cacheDir = path.join(root, 'cache')
    const staleTsxCache: RepoIndex = {
      schemaVersion: REPO_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: 123,
      excludedDirs: [],
      files: [{
        path: 'src/App.tsx',
        lang: 'typescript',
        mtimeMs: sourceStat.mtimeMs,
        symbols: [],
        diagnostic: { status: 'partial', errorCount: 12, missingCount: 4, issues: [{ kind: 'ERROR', line: 1 }] },
      }],
    }
    await saveIndex(defaultCachePath(root, cacheDir), staleTsxCache)

    const rebuilt = await buildIndexWithCache(root, {}, cacheDir)
    expect(rebuilt.files).toHaveLength(1)
    expect(rebuilt.files[0]).toMatchObject({
      path: 'src/App.tsx',
      lang: 'tsx',
      diagnostic: { status: 'parsed', errorCount: 0, missingCount: 0, issues: [] },
    })
    expect(rebuilt.files[0].symbols.some((s) => s.name === 'AccountWorkspace')).toBe(true)
  })

  it('stores caches under DSH data dir by default without creating .dsh-code-index inside the repo', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, '.git'))
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src', 'index.ts'), 'export function cleanRepo() { return 1 }\n')

    const customHostHome = await tempDir()
    const hostDataDir = resolveDefaultDataDir((...parts) => path.join(customHostHome, ...parts))
    expect(hostDataDir).toBe(path.join(customHostHome, 'data', 'code-index'))

    const location = resolveCacheLocation(root, {
      storageMode: 'dsh-data',
      dshHomePath: (...parts) => path.join(customHostHome, ...parts),
    })
    expect(location.mode).toBe('dsh-data')
    expect(location.indexesDir).toBe(path.join(hostDataDir, 'indexes'))
    expect(location.registryPath).toBe(path.join(hostDataDir, 'registry.json'))

    await buildIndexWithCache(root, {}, location.indexesDir)
    expect(await loadIndex(location.cachePath)).not.toBeNull()
    await expect(stat(path.join(root, CACHE_DIR_NAME))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('migrates legacy in-repo .dsh-code-index cache once into centralized storage without writing back to repo', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    const tsPath = path.join(root, 'src', 'keep.ts')
    const tsxPath = path.join(root, 'src', 'View.tsx')
    await writeFile(tsPath, 'export const untouched = 1\n')
    await writeFile(tsxPath, 'export function MigratedView() { return <div>ok</div> }\n')
    const tsStat = await stat(tsPath)
    const tsxStat = await stat(tsxPath)

    const legacyInRepoPath = repoCachePath(root)
    const legacy: RepoIndex = {
      schemaVersion: REPO_INDEX_SCHEMA_VERSION,
      root,
      generatedAt: 100,
      excludedDirs: [],
      files: [
        {
          path: 'src/keep.ts',
          lang: 'typescript',
          mtimeMs: tsStat.mtimeMs,
          sourceDigest: createHash('sha256').update(await readFile(tsPath)).digest('hex'),
          symbols: [{
            id: 'sym:v1:src/keep.ts#owner:fromLegacyInRepo@1',
            name: 'fromLegacyInRepo',
            kind: 'variable',
            file: 'src/keep.ts',
            line: 1,
            endLine: 1,
            exported: true,
            signature: 'fromLegacyInRepo',
            scope: [],
            ordinal: 1,
          }],
        },
        {
          path: 'src/View.tsx',
          lang: 'typescript',
          mtimeMs: tsxStat.mtimeMs,
          symbols: [],
          diagnostic: { status: 'partial', errorCount: 5, missingCount: 2, issues: [{ kind: 'ERROR', line: 1 }] },
        },
      ],
    }
    await saveIndex(legacyInRepoPath, legacy)
    const beforeLegacyStat = await stat(legacyInRepoPath)

    const centralBase = await tempDir()
    const location = resolveCacheLocation(root, { cacheDir: centralBase })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const migrated = await buildIndexWithCache(root, {}, location.indexesDir)

    // Unchanged TS file reused the legacy in-repo extraction; stale TSX re-parsed with tree-sitter-tsx.
    const keepFile = migrated.files.find((f) => f.path === 'src/keep.ts')!
    const viewFile = migrated.files.find((f) => f.path === 'src/View.tsx')!
    expect(keepFile.symbols[0].name).toBe('fromLegacyInRepo')
    expect(viewFile.lang).toBe('tsx')
    expect(viewFile.diagnostic?.status).toBe('parsed')
    expect(viewFile.symbols.some((s) => s.name === 'MigratedView')).toBe(true)

    // New write landed strictly in centralized storage; legacy in-repo cache was not rewritten.
    expect(await loadIndex(location.cachePath)).not.toBeNull()
    const afterLegacyStat = await stat(legacyInRepoPath)
    expect(afterLegacyStat.mtimeMs).toBe(beforeLegacyStat.mtimeMs)
  })

  it('tracks sessions and linked Git worktree metadata in registry.json and supports pruning', async () => {
    const parent = await tempDir()
    const dataDir = await tempDir()
    const primary = path.join(parent, 'primary')
    const linked = path.join(parent, 'linked')
    await mkdir(path.join(primary, 'src'), { recursive: true })
    await writeFile(path.join(primary, 'src/index.ts'), 'export const primary = 1\n')
    execFileSync('git', ['init', '--quiet', primary])
    execFileSync('git', ['-C', primary, 'config', 'user.name', 'Store Test'])
    execFileSync('git', ['-C', primary, 'config', 'user.email', 'store@example.invalid'])
    execFileSync('git', ['-C', primary, 'add', '.'])
    execFileSync('git', ['-C', primary, 'commit', '--quiet', '-m', 'init'])
    execFileSync('git', ['-C', primary, 'worktree', 'add', '--quiet', '--detach', linked])

    let linkedRemoved = false
    try {
      const primaryLoc = resolveCacheLocation(primary, { cacheDir: dataDir })
      const linkedLoc = resolveCacheLocation(linked, { cacheDir: dataDir })
      expect(primaryLoc.hash).not.toBe(linkedLoc.hash)

      const primaryIdx = await buildIndexWithCache(primary, {}, primaryLoc.indexesDir)
      const linkedIdx = await buildIndexWithCache(linked, {}, linkedLoc.indexesDir)

      await recordCacheAccess(primaryLoc, {
        canonicalRoot: primary,
        index: primaryIdx,
        sessionId: 'sess-a',
        cwd: path.join(primary, 'src'),
        now: 1000,
      })
      await recordCacheAccess(primaryLoc, {
        canonicalRoot: primary,
        index: primaryIdx,
        sessionId: 'sess-b',
        cwd: primary,
        now: 2000,
      })
      await recordCacheAccess(linkedLoc, {
        canonicalRoot: linked,
        index: linkedIdx,
        sessionId: 'sess-wt',
        cwd: linked,
        now: 3000,
      })

      const registry = await loadCacheRegistry(primaryLoc.registryPath!)
      const primaryEntry = registry.entries[primaryLoc.hash]
      const linkedEntry = registry.entries[linkedLoc.hash]
      expect(primaryEntry.sessionIds).toEqual(['sess-b', 'sess-a'])
      expect(primaryEntry.sessions['sess-a'].cwd).toBe(path.join(primary, 'src'))
      expect(primaryEntry.git.isWorktree).toBe(false)
      expect(linkedEntry.git.isWorktree).toBe(true)
      expect(primaryEntry.git.gitCommonDir).toBeTruthy()
      expect(linkedEntry.git.gitCommonDir).toBe(primaryEntry.git.gitCommonDir)
      expect(linkedEntry.indexFile).toBe(`indexes/${linkedLoc.hash}.json`)

      // Worktree metadata helper stays consistent.
      expect((await readGitWorktreeMetadata(linked)).isWorktree).toBe(true)

      // Detach sess-a via activeSessionIds and remove linked worktree before pruning.
      execFileSync('git', ['-C', primary, 'worktree', 'remove', '--force', linked])
      linkedRemoved = true
      const pruned = await pruneCacheRegistry(dataDir, {
        activeSessionIds: new Set(['sess-b']),
        removeMissingRepos: true,
        now: 4000,
      })
      expect(pruned.removedHashes).toEqual([linkedLoc.hash])
      expect(pruned.removedSessions).toBeGreaterThanOrEqual(1)
      await expect(stat(linkedLoc.cachePath)).rejects.toMatchObject({ code: 'ENOENT' })

      const afterPrune = await loadCacheRegistry(primaryLoc.registryPath!)
      expect(afterPrune.entries[linkedLoc.hash]).toBeUndefined()
      expect(afterPrune.entries[primaryLoc.hash].sessionIds).toEqual(['sess-b'])
    } finally {
      if (!linkedRemoved) {
        try {
          execFileSync('git', ['-C', primary, 'worktree', 'remove', '--force', linked])
        } catch {
          // already removed
        }
      }
    }
  })

  it('supports opt-in storageMode: repo for legacy in-repo caches', async () => {
    const root = await tempDir()
    await mkdir(path.join(root, 'src'))
    await writeFile(path.join(root, 'src/a.ts'), 'export const x = 1\n')
    const location = resolveCacheLocation(root, { storageMode: 'repo' })
    expect(location.mode).toBe('repo')
    expect(location.registryPath).toBeNull()
    expect(location.cachePath).toBe(repoCachePath(root))
    await buildIndexWithCache(root, {}, location.indexesDir)
    expect(await loadIndex(repoCachePath(root))).not.toBeNull()
  })
})
