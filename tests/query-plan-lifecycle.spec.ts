import { expect, it, vi } from 'vitest'
import { clearExtractionQueries, extractAll, ownExtractionQueries } from '../src/extract.js'
const counts = vi.hoisted(() => ({ create: 0, remove: 0 }))
vi.mock('web-tree-sitter', async (load) => {
  const ts = await load<typeof import('web-tree-sitter')>()
  return { ...ts, Query: class extends ts.Query {
    constructor(...args: ConstructorParameters<typeof ts.Query>) { super(...args); counts.create++ }
    override delete() { super.delete(); counts.remove++ }
  } }
})

it('reuses one query trio per grammar, releases on unload and recompiles after remount', async () => {
  const run = () => extractAll('export function work(){ return 1 }', 'typescript', 'a.ts')
  const first = await run()
  expect(counts.create).toBe(3)
  expect(await Promise.all([run(), run()])).toEqual([first, first])
  expect(counts.create).toBe(3)
  await extractAll('def other(): pass', 'python', 'p.py')
  expect(counts.create).toBe(6)
  clearExtractionQueries()
  expect(counts.remove).toBe(6)
  expect(await run()).toEqual(first)
  expect(counts.create).toBe(9)
  clearExtractionQueries()
  expect(counts.remove).toBe(9)
})

it('does not release a newly mounted owner when an older owner finishes teardown', async () => {
  const old = ownExtractionQueries()
  const newer = ownExtractionQueries()
  const before = { ...counts }
  const run = () => extractAll('function x() {}', 'typescript', 'x.ts')
  await run()
  old()
  old() // a repeated cleanup must not steal the other lease
  await run()
  expect(counts.create - before.create).toBe(3)
  expect(counts.remove - before.remove).toBe(0)
  newer()
  expect(counts.remove - before.remove).toBe(3)
})
