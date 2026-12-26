import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildIndex, buildIndexWithCache } from '../src/buildIndex.js'
import { RepoContextManager } from '../src/repo-context.js'
import { isGitIgnoredPath, type GitIgnoreMatcherCache } from '../src/scan.js'
import { sourceReader } from '../src/source-excerpts.js'
import { resolveCacheLocation } from '../src/store.js'

const dirs: string[] = []
async function temp() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cix-rev-'))
  dirs.push(root)
  return root
}
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }) })

describe('observed revisions match cold builds', () => {
  it('does not bind new bytes to an old symbol when mtime and length match', async () => {
    const root = await temp(), dir = await temp(), file = path.join(root, 'src.ts')
    const write = async (name: string) => {
      await writeFile(file, 'export const ' + name + ' = 1')
      await utimes(file, 1700000000, 1700000000)
    }
    await write('oldName')
    const old = await buildIndexWithCache(root, {}, dir)
    await write('newName')
    const fresh = await buildIndexWithCache(root, {}, dir)
    expect(fresh.files[0].symbols.map(s => s.name)).toEqual(['newName'])
    expect(fresh.files).toEqual((await buildIndex(root)).files)
    expect(await sourceReader(old)('src.ts', 'current')).toBeNull()
  })

  it('tracks a newly present extends file, removed/ignored configs and manifestless package dirs', async () => {
    const root = await temp()
    const write = async (file: string, text: string) => {
      const abs = path.join(root, file)
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, text)
    }
    await write('tsconfig.json', '{"extends":"./base.json"}')
    await write('pnpm-workspace.yaml', 'packages:\n  - "pkgs/*"\n')
    await write('pkgs/one/a.ts', '')
    const first = await buildIndex(root)
    await write('base.json', '{"compilerOptions":{"paths":{"@/*":["src/*"]}}}')
    await write('pkgs/two/b.ts', '')
    const second = await buildIndex(root, {}, first)
    expect(second.resolution).toEqual((await buildIndex(root)).resolution)
    expect(second.resolution?.workspacePackages?.map(p => p.dirPrefix)).toContain('pkgs/two')
    expect(second.resolution?.tsConfigs[0]?.paths['@/*']).toEqual(['src/*'])
    await write('.gitignore', 'tsconfig.json\n')
    const third = await buildIndex(root, {}, second)
    expect(third.resolution).toEqual((await buildIndex(root)).resolution)
    expect(third.resolution?.tsConfigs).toEqual([])
  })

  it('reloads watcher ignore rules replaced with the same length and restored mtime', async () => {
    const root = await temp(), cache: GitIgnoreMatcherCache = new Map()
    const file = path.join(root, '.gitignore')
    for (const name of ['a.ts', 'b.ts']) {
      await writeFile(file, name)
      await utimes(file, 1700000000, 1700000000)
      expect(isGitIgnoredPath(root, 'a.ts', cache)).toBe(name === 'a.ts')
      expect(isGitIgnoredPath(root, 'b.ts', cache)).toBe(name === 'b.ts')
    }
  })

  it('does not create a context or watcher after disposal races an initial realpath', async () => {
    const root = await temp()
    const manager = new RepoContextManager({ indexOptions: () => ({}), watch: true })
    const outcome = manager.get(root).catch(err => err as Error)
    await manager.dispose()
    expect(await outcome).toMatchObject({ message: 'repo context manager is disposed' })
    expect(manager.getContext(root)).toBeUndefined()
  })

  it('shares the managed snapshot for unchanged content without losing session registrations', async () => {
    const root = await temp(), dir = await temp(), location = resolveCacheLocation(root, {cacheDir: dir})
    const manager = new RepoContextManager({ indexOptions: () => ({}), resolveCacheLocation: () => location, watch: false })
    try {
      await writeFile(path.join(root, 'q.ts'), 'export const first = 1')
      const first = await manager.get(root, false, { sessionId: 'A' })
      const before = (await stat(location.cachePath)).mtimeMs
      const second = await manager.get(root, false, { sessionId: 'B' })
      expect(second).toBe(first)
      expect(Object.isFrozen(first.files[0].symbols[0])).toBe(true)
      expect((await stat(location.cachePath)).mtimeMs).toBe(before)
      expect(await manager.get(root, true)).toBe(first)
      expect((await stat(location.cachePath)).mtimeMs).toBe(before)
      const registry = JSON.parse(await readFile(location.registryPath!, 'utf8'))
      expect(registry.entries[location.hash].sessionIds.slice().sort()).toEqual(['A','B'])
      await writeFile(path.join(root, 'q.ts'), 'export const fresh = 2')
      expect(await manager.get(root)).not.toBe(first)
      expect(first.files[0].symbols[0].name).toBe('first')
    } finally { await manager.dispose() }
  })
})
