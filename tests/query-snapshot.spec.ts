import { describe, expect, it } from 'vitest'
import { buildChangeContext } from '../src/change-context.js'
import { REPO_INDEX_SCHEMA_VERSION, type RepoIndex, type CallInfo } from '../src/types.js'
import { buildReferenceGraph, buildSymbolTable, callerCounts, countsForQuery, graphForQuery, registerQuerySnapshot, queryRefs, symbolRefs } from '../src/refgraph.js'

function repo(): RepoIndex {
  const call = (name: string, line: number): CallInfo => ({ name, from: 'main', fromId: 'm', line, qualifier: null })
  return { root: '/repo', schemaVersion: REPO_INDEX_SCHEMA_VERSION, generatedAt: 0, excludedDirs: [],
    files: [{ path: 'm.ts', mtimeMs: 1, lang: 'typescript', imports: [], calls: [call('helper', 2), call('setTimeout', 3), call('helper', 4)],
      symbols: ['main', 'helper'].map((name, i) => ({ id: i ? 'h' : 'm', name, file: 'm.ts', line: 1, endLine: 4,
        exported: true, kind: 'function', signature: name+'()', ordinal: 1, scope: [] })) }] }
}
describe('query snapshot ownership', () => {
  it('retains only registered snapshots; public builders return independent views', () => {
    const ix = registerQuerySnapshot(repo())
    expect(graphForQuery(ix)).toBe(graphForQuery(ix))
    expect(countsForQuery(ix)).toBe(countsForQuery(ix))
    buildReferenceGraph(ix).incoming.clear(); callerCounts(ix).clear(); buildSymbolTable(ix).clear()
    expect(symbolRefs(ix, 'helper').callers).toHaveLength(2)
    expect(countsForQuery(ix).get('helper')).toBe(2)
    expect(graphForQuery(registerQuerySnapshot(repo()))).not.toBe(graphForQuery(ix))
  })
  it('does not expose a live graph location in mutable change-context results', async () => {
    const ix = registerQuerySnapshot(repo())
    const input = { kind: 'symbols' as const, symbolIds: ['h'] }
    const first = await buildChangeContext(ix, input)
    const site = first.directCallers[0]!.via.callSite
    expect(site.line).toBe(2)
    site.line = 937
    const later = await buildChangeContext(ix, input)
    expect(later.directCallers[0]!.via.callSite).not.toBe(site)
    expect(later.directCallers[0]!.via.callSite.line).toBe(2)
  })
  it('does not memoize external mutable inputs', () => {
    const ix = repo()
    expect(symbolRefs(ix, 'helper').callers).toHaveLength(2)
    ix.files[0]!.calls = []
    expect(symbolRefs(ix, 'helper').callers).toEqual([])
  })
  it('keeps unknown callee names, both directional outputs and accurate limited counts', () => {
    const ix = registerQuerySnapshot(repo())
    const callers = queryRefs(ix, 'helper', 1, 'callers')
    expect(callers).toMatchObject({ callerCount: 2, calleeCount: 0, callers: [{ line: 2 }], callees: [] })
    const callees = queryRefs(ix, 'main', 1, 'callees')
    expect(callees).toMatchObject({ calleeCount: 2, callerCount: 0, callees: [{ name: 'helper' }], callers: [] })
    expect(queryRefs(ix, 'setTimeout', 5, 'callers').callers).toEqual([{ file: 'm.ts', line: 3, from: 'main' }])
    expect(queryRefs(ix, 'main', 0, 'callees')).toMatchObject({ calleeCount: 2, callees: [] })
    const plain = symbolRefs(ix, 'main')
    expect(Object.keys(plain).sort()).toEqual(['callees', 'callers', 'defs'])
  })
})
