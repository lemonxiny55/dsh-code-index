import { describe, expect, it } from 'vitest'
import { extractAll } from '../src/extract.js'
import { buildReferenceGraph } from '../src/refgraph.js'
import { REPO_INDEX_SCHEMA_VERSION, type IndexedFile } from '../src/types.js'

async function graphFor(files: Record<string, string>) {
  const rows: IndexedFile[] = []
  for (const [path, source] of Object.entries(files)) {
    const lang = /\.[cm]js$/.test(path) ? 'javascript' : 'typescript'
    rows.push({ path, lang, mtimeMs: 0, ...await extractAll(source, lang, path) })
  }
  const graph = buildReferenceGraph({ root: '/test', generatedAt: 0, excludedDirs: [],
    schemaVersion: REPO_INDEX_SCHEMA_VERSION, files: rows })
  return { rows, edges: [...graph.outgoing.values()].flat().concat(graph.moduleLevelEdges)
    .map(e => ({ name: e.name, from: e.sourceId && graph.symbolsById.get(e.sourceId)?.name,
      target: graph.symbolsById.get(e.targetId)!, at: e.callSite, resolution: e.resolution })) }
}

describe('call-site and module export identities', () => {
  it('preserves the actual two receivers and repeated calls, independent of line layout', async () => {
    for (const sep of [' ', '\n']) {
      const {edges} = await graphFor({
        'first.ts': 'export function first() {}',
        'other.ts': 'export function go() {}',
        'app.ts': "import { first as go } from './first'; import * as ns from './other'; function test() { go();" + sep + "ns.go(); go(); }",
      })
      const calls = edges.filter(e => e.from === 'test')
      expect(calls.map(e => e.target.file).sort()).toEqual(['first.ts','first.ts','other.ts'])
      expect(new Set(calls.map(e => e.at.offset)).size).toBe(3)
    }
  })

  it('does not confuse a private spelling with an exported alias, including namespace forwarding', async () => {
    const {edges} = await graphFor({
      'leaf.ts': 'function implementation() {} export { implementation as actual };',
      'barrel.ts': "import { actual as f } from './leaf'; export { f as run }; function owner() { function run() {} }",
      'outer.ts': "export * as api from './barrel';",
      'app.ts': "import {run} from './barrel'; import * as ns from './barrel'; import { api } from './outer'; function start(){ run(); ns.run(); api.run(); }",
    })
    const calls = edges.filter(e => e.from === 'start')
    expect(calls).toHaveLength(3)
    expect(calls.every(e => e.target.file === 'leaf.ts' && e.target.name === 'implementation')).toBe(true)
    expect(calls.filter(e => e.resolution === 'exact')).toHaveLength(1)
  })

  it('distinguishes default from named export even if local names collide; star never exports default', async () => {
    const {edges} = await graphFor({
      'leaf.ts': 'export function alias() {} function primary(){} export default primary;',
      'forward.ts': "export {default as named} from './leaf';",
      'app.ts': "import alias from './leaf'; import {named} from './forward'; function start(){ alias(); named(); }",
    })
    const calls = edges.filter(e => e.from === 'start')
    expect(calls.map(e => e.target.name)).toEqual(['primary','primary'])
  })

  it('parameter, destructuring alias, block local and namespace receiver shadow import, not other uses', async () => {
    const {rows, edges} = await graphFor({
      'impl.ts': 'export function run() {}',
      'use.ts': ["import { run } from './impl'; import * as ns from './impl';",
        "function caller(run: () => void){ run() }",
        "function nested({ fn: run }: {fn: Function}){ const callback = () => run(); }",
        "function receiver(ns: Record<string, Function>) { ns.run(); }",
        "function block() { { const run = () => 1; run(); } run(); }",
        "function genuine(x: typeof run){ run(); }"].join('\n'),
    })
    const file = rows.find(f => f.path === 'use.ts')!
    expect(file.calls?.filter(c => c.shadowedImport).map(c => c.line)).toEqual([2,3,4,5])
    expect(edges.filter(e => e.target.name === 'run').map(e => e.from)).toEqual(['block','genuine'])
  })
})

describe('nearest binding and explicit CommonJS exports', () => {
  it('uses a nearer declared function instead of dropping its call because of an outer parameter', async () => {
    const { edges } = await graphFor({
      'lib.ts': 'export function run() {}',
      'use.ts': "import {run} from './lib'; export function outer(run:()=>void) { run(); function inner(){ function run(){} return run() }; inner() }",
    })
    expect(edges.filter(e => e.name === 'run').map(e => [e.from, e.target.file, e.resolution]))
      .toEqual([['inner', 'use.ts', 'exact']])
  })
  it('keeps direct CommonJS named exports without promoting unrelated or replaced declarations', async () => {
    const { edges } = await graphFor({
      'one.cjs': 'function one(){}; exports.run = one;',
      'two.cjs': 'function two(){}; module.exports.run = two;',
      'off.cjs': 'function hidden(){}; exports.run = hidden; module.exports = {};',
      'use.mjs': "import {run as a} from './one.cjs'; import {run as b} from './two.cjs'; import {run as c} from './off.cjs'; function main(){a(); b(); c()}",
    })
    expect(edges.filter(e => e.from === 'main' && e.resolution === 'exact').map(e => [e.name, e.target.name]))
      .toEqual([['a', 'one'], ['b', 'two']])
  })

  it('records exportNames for ambient declare exports and alias clauses', async () => {
    const { rows, edges } = await graphFor({
      'ambient.ts': 'export declare class Client {}\ndeclare class Internal {}\nexport { Internal as Exposed };\n',
      'use.ts': "import { Client, Exposed } from './ambient'; function main() { new Client(); new Exposed(); }",
    })
    const decls = rows.find(f => f.path === 'ambient.ts')!.symbols
    expect(decls.find(s => s.name === 'Client')?.exportNames).toEqual(['Client'])
    expect(decls.find(s => s.name === 'Internal')?.exportNames).toEqual(['Exposed'])
    expect(edges.filter(e => e.from === 'main' && e.resolution === 'exact').map(e => [e.name, e.target.name]))
      .toEqual([['Client', 'Client'], ['Exposed', 'Internal']])
  })
})
