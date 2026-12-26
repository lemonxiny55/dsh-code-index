import { afterEach, expect, it, vi } from 'vitest'
import { apply, REPO_INDEX_SCHEMA_VERSION, type RepoIndex } from '../src/index.js'
import type { PluginConfig } from '../src/config.js'
import { RepoContextManager } from '../src/repo-context.js'
import * as repomap from '../src/repomap.js'

afterEach(() => vi.restoreAllMocks())

function host(config: PluginConfig) {
  let dispose: (() => void) | undefined
  let update!: () => void
  let prompt: ((context: unknown) => string) | undefined
  const names = new Set<string>()
  const register = vi.fn((tool: { name: string }) => {
    if (names.has(tool.name)) throw new Error('duplicate tool')
    names.add(tool.name)
    return () => { names.delete(tool.name) }
  })
  apply({
    effect(fn) { dispose = fn() ?? undefined },
    tools: { register },
    on(_event, run) { update = run; return () => {} },
    systemPrompt: { section(section) {
      if (prompt || typeof section.text !== 'function') throw new Error('unexpected section')
      prompt = section.text
      return () => { prompt = undefined }
    } },
  }, config)
  return {
    names, register,
    update(next: PluginConfig) { Object.assign(config, next); update() },
    render(id: string) { return prompt?.({ session: { header: { id, cwd: process.cwd() } } }) },
    dispose: () => dispose?.(),
  }
}

it('reconciles changed tools and prompt without duplicate registrations or stale handles', () => {
  const h = host({ externalWatch: false })
  try {
    expect(h.names.size).toBe(7)
    h.update({ autoInject: false, codeHealth: true, toolSurface: 'compact' })
    expect([...h.names].sort()).toEqual(['code_context', 'code_health', 'code_index'])
    expect(h.render('a')).toBeUndefined()
    h.update({ codeHealth: false, toolSurface: 'full' })
    expect(h.names.size).toBe(7)
    const count = h.register.mock.calls.length
    h.update({ autoInject: true })
    expect(h.register).toHaveBeenCalledTimes(count)
  } finally {
    h.dispose()
  }
  expect(h.names.size).toBe(0)
  expect(h.render('a')).toBeUndefined()
})

function gate<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

function snapshot(root: string): RepoIndex {
  const file = 'src/project.ts'
  return {
    schemaVersion: REPO_INDEX_SCHEMA_VERSION, root, generatedAt: 1, excludedDirs: [],
    files: [{path: file, lang: 'typescript', mtimeMs: 1, symbols: [{
      name: 'entry', kind: 'function', signature: 'entry()', id: 'entry', file, scope: [],
      ordinal: 1, line: 1, endLine: 1, exported: true,
    }]}],
  }
}

it('ranks one shared snapshot once while registering every distinct concurrent session', async () => {
  const answer = gate<RepoIndex>()
  const get = vi.spyOn(RepoContextManager.prototype, 'get').mockReturnValue(answer.promise)
  const rank = vi.spyOn(repomap, 'rankRepoMap')
  const h = host({ externalWatch: false })
  try {
    const ids = Array.from({ length: 6 }, (_, i) => 'session-' + i)
    for (const id of [...ids, ...ids]) expect(h.render(id)).toBe('')
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(ids.length))
    expect(new Set(get.mock.calls.map(call => call[2]?.sessionId))).toEqual(new Set(ids))
    answer.resolve(snapshot('/shared'))
    await vi.waitFor(() => expect(h.render(ids[0])).toContain('Project: /shared'))
    expect(rank).toHaveBeenCalledOnce()
  } finally { h.dispose() }
})

it('does not publish a map completed under an obsolete config', async () => {
  const old = gate<RepoIndex>()
  const get = vi.spyOn(RepoContextManager.prototype, 'get')
    .mockReturnValueOnce(old.promise).mockResolvedValue(snapshot('/new'))
  const h = host({ externalWatch: false })
  try {
    expect(h.render('a')).toBe('')
    await vi.waitFor(() => expect(get).toHaveBeenCalledOnce())
    h.update({ mapTopFiles: 2 })
    await vi.waitFor(() => expect(h.render('a')).toContain('Project: /new'))
    old.resolve(snapshot('/old'))
    await old.promise
    await Promise.resolve()
    expect(h.render('a')).toContain('Project: /new')
  } finally { h.dispose() }
})

it('preserves a valid or concurrent map when a later concurrent refresh fails', async () => {
  const ok = gate<RepoIndex>()
  let fail!: (error: Error) => void
  const failed = new Promise<RepoIndex>((_, reject) => { fail = reject })
  const get = vi.spyOn(RepoContextManager.prototype, 'get')
    .mockReturnValueOnce(ok.promise)
    .mockReturnValueOnce(failed)
  const h = host({ externalWatch: false, mapTtlMs: 60_000 })
  try {
    expect(h.render('session-a')).toBe('')
    expect(h.render('session-b')).toBe('')
    await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2))
    fail(new Error('transient io failure'))
    await failed.catch(() => {})
    ok.resolve(snapshot('/healthy'))
    await vi.waitFor(() => expect(h.render('session-a')).toContain('Project: /healthy'))
    expect(h.render('session-b')).toContain('Project: /healthy')
  } finally { h.dispose() }
})
