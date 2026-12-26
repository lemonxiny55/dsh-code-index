import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { buildIndex } from '../src/buildIndex.js'
import { buildChangeContext } from '../src/change-context.js'
import { buildReviewBrief, renderReviewBrief, type ReviewBriefV1 } from '../src/review-brief.js'
import { tools } from '../src/tools.js'

/**
 * Tightened Phase 2 runtime prompt & Review Brief budget baselines:
 * - Default 7 full-surface tools (codeHealth: false):
 *   - Pure prose (tool + param descriptions): 2,276 UTF-8 bytes (was 4,366 B, -47.9%)
 *   - Full ToolRuntime JSON schema array: 4,716 UTF-8 bytes (was 6,796 B, -30.6%)
 * - All 8 tools (codeHealth: true):
 *   - Full ToolRuntime JSON schema array: 5,035 UTF-8 bytes (was 7,294 B, -31.0%)
 * - Review Brief 0-item skeleton (budgetChars: 5000):
 *   - text: 356 chars (was 874 chars, -59.3%)
 *   - full {text, brief} envelope: 1,084 chars (was 1,630 chars, -33.5%)
 */
const DEFAULT_7_SCHEMA_MAX_BYTES = 5_000
const DEFAULT_7_PROSE_MAX_BYTES = 2_800
const ALL_8_SCHEMA_MAX_BYTES = 5_350

const REVIEW_ZERO_ITEM_TEXT_MAX_CHARS = 420
const REVIEW_ZERO_ITEM_ENVELOPE_MAX_CHARS = 1_180
const REVIEW_BUDGET_5000_MIN_SOURCE_RATIO = 0.11
const REVIEW_MULTI_FUNC_5000_MIN_SOURCE_RATIO = 0.16

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })),
  )
})

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: 'pipe' })
}

describe('runtime prompt and Review Brief budget baselines', () => {
  it('locks the tightened default 7-tool and 8-tool JSON schema byte ceilings', async () => {
    const ctx = new Context()
    ctx.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
    const runtime = new ToolRuntime(ctx)
    const disposers = tools.map((tool) => runtime.register(tool))
    try {
      const allSchemas = runtime.schemas()
      const defaultSchemas = allSchemas.filter((schema) => schema.name !== 'code_health')
      expect(defaultSchemas).toHaveLength(7)
      expect(allSchemas).toHaveLength(8)

      const defaultSchemaBytes = Buffer.byteLength(JSON.stringify(defaultSchemas), 'utf8')
      const allSchemaBytes = Buffer.byteLength(JSON.stringify(allSchemas), 'utf8')
      const defaultProseBytes = defaultSchemas.reduce((sum, schema) => {
        const descBytes = Buffer.byteLength(schema.description ?? '', 'utf8')
        const props = (schema.parameters as { properties?: Record<string, { description?: string }> })?.properties ?? {}
        const paramBytes = Object.values(props).reduce(
          (acc, prop) => acc + Buffer.byteLength(prop.description ?? '', 'utf8'),
          0,
        )
        return sum + descBytes + paramBytes
      }, 0)

      expect(defaultSchemaBytes).toBeLessThanOrEqual(DEFAULT_7_SCHEMA_MAX_BYTES)
      expect(defaultProseBytes).toBeLessThanOrEqual(DEFAULT_7_PROSE_MAX_BYTES)
      expect(allSchemaBytes).toBeLessThanOrEqual(ALL_8_SCHEMA_MAX_BYTES)
    } finally {
      for (const dispose of disposers.reverse()) dispose()
      await ctx.fiber.dispose()
    }
  })

  it('locks the tightened 0-item Review Brief skeleton overhead under budgetChars: 5000', () => {
    const fixedTs = Date.UTC(2026, 0, 1, 0, 0, 0)
    const brief: ReviewBriefV1 = {
      version: 1,
      status: 'bounded',
      scope: 'indexed-static-only',
      verification: 'not-run',
      repository: {
        root: '/workspace/project',
        head: 'a'.repeat(40),
        baseRef: 'a'.repeat(40),
        dirty: true,
        indexedAt: fixedTs,
        observedAt: fixedTs,
        snapshot: 'non-atomic',
      },
      summary: {
        source: 'git',
        changes: 0,
        relations: 0,
        tests: 0,
        unmapped: 0,
        index: { parsed: 10, partial: 0, failed: 0, unknown: 0 },
      },
      changes: [],
      relations: [],
      tests: [],
      warnings: [],
      gaps: ['no-changed-symbols', 'no-test-candidates', 'non-atomic-snapshot'],
      omitted: { changes: 0, relations: 0, tests: 0, warnings: 0, sourceBodies: 0 },
      budget: { limit: 5000, usedChars: 0 },
    }

    let text = ''
    for (let i = 0; i < 8; i++) {
      text = renderReviewBrief(brief)
      const used = JSON.stringify({ text, brief }).length
      if (used === brief.budget.usedChars) break
      brief.budget.usedChars = used
    }

    expect(text).toContain('Review Brief [static-only; non-atomic; tests not-run]')
    expect(text).toContain('0 static relations (not proof of no callers or runtime impact).')
    expect(text.length).toBeLessThanOrEqual(REVIEW_ZERO_ITEM_TEXT_MAX_CHARS)
    expect(brief.budget.usedChars).toBeLessThanOrEqual(REVIEW_ZERO_ITEM_ENVELOPE_MAX_CHARS)
    expect(brief.budget.usedChars).toBe(JSON.stringify({ text, brief }).length)
  })

  it('locks the realistic multi-caller Review Brief budget and recall baselines under budgetChars: 5000', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-review-budget-'))
    tempDirs.push(root)
    await mkdir(path.join(root, 'src'), { recursive: true })
    await mkdir(path.join(root, 'tests'), { recursive: true })

    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: 'budget-fixture', scripts: { test: 'vitest run' }, devDependencies: { vitest: '^4.0.0' } }),
      'utf8',
    )
    const coreBefore = [
      'export function computeOrderTotal(items: number[], taxRate: number, discount: number): number {',
      '  const subtotal = items.reduce((acc, price) => acc + Math.max(0, price), 0)',
      '  const discounted = Math.max(0, subtotal - discount)',
      '  const tax = Math.round(discounted * taxRate * 100) / 100',
      '  return Math.round((discounted + tax) * 100) / 100',
      '}',
      '',
    ].join('\n')
    const coreAfter = [
      'export function computeOrderTotal(items: number[], taxRate: number, discount: number): number {',
      '  const subtotal = items.reduce((acc, price) => acc + Math.max(0, price), 0)',
      '  const boundedDiscount = Math.min(subtotal, Math.max(0, discount))',
      '  const discounted = subtotal - boundedDiscount',
      '  const normalizedRate = Math.min(1, Math.max(0, taxRate))',
      '  const tax = Math.round(discounted * normalizedRate * 100) / 100',
      '  const total = Math.round((discounted + tax) * 100) / 100',
      '  if (!Number.isFinite(total)) throw new Error("invalid order total")',
      '  return total',
      '}',
      '',
    ].join('\n')

    await writeFile(path.join(root, 'src/pricing.ts'), coreBefore, 'utf8')
    for (let i = 1; i <= 6; i++) {
      await writeFile(
        path.join(root, `src/caller${i}.ts`),
        `import { computeOrderTotal } from './pricing'\nexport function runCaller${i}(items: number[]) { return computeOrderTotal(items, 0.08, ${i}) }\n`,
        'utf8',
      )
      await writeFile(
        path.join(root, `tests/caller${i}.spec.ts`),
        `import { runCaller${i} } from '../src/caller${i}'\nexport function testCaller${i}() { return runCaller${i}([10, 20]) }\n`,
        'utf8',
      )
    }

    git(root, 'init', '-q')
    git(root, 'add', '.')
    git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'base')
    await writeFile(path.join(root, 'src/pricing.ts'), coreAfter, 'utf8')

    const index = await buildIndex(root)
    const change = await buildChangeContext(index, { kind: 'git', root, baseRef: 'HEAD' })
    const output = await buildReviewBrief(index, change, 5000)

    expect(output.brief.status).toBe('bounded')
    if (output.brief.status !== 'bounded') throw new Error('expected bounded ReviewBrief')
    expect(output.brief.budget.usedChars).toBe(JSON.stringify(output).length)
    expect(output.brief.budget.usedChars).toBeLessThanOrEqual(5000)

    const uniqueSourceChars = output.brief.changes.reduce((sum, row) => sum + (row.code?.length ?? 0), 0)
    const sourceRatio = uniqueSourceChars / 5000
    expect(uniqueSourceChars).toBe(559)
    expect(sourceRatio).toBeGreaterThanOrEqual(REVIEW_BUDGET_5000_MIN_SOURCE_RATIO)
    // Improved recall after Phase 2 template slimming (was 3 relations / 2 tests; now >= 4 / >= 4).
    expect(output.brief.relations.length).toBeGreaterThanOrEqual(4)
    expect(output.brief.tests.length).toBeGreaterThanOrEqual(4)
    for (const rel of output.brief.relations) {
      if (rel.kind === 'call') expect(rel.via.callSite).not.toHaveProperty('offset')
    }

    // Multi-function edit: verify higher real source density (>= 16%) fits within budgetChars: 5000.
    const multiAfter = [
      coreAfter.trimEnd(),
      '',
      'export function formatOrderSummary(customer: string, total: number, currency: string): string {',
      '  const cleanCustomer = customer.trim() || "guest"',
      '  const normalizedCurrency = currency.trim().toUpperCase() || "USD"',
      '  return `${cleanCustomer}: ${normalizedCurrency} ${total.toFixed(2)}`',
      '}',
      '',
    ].join('\n')
    await writeFile(path.join(root, 'src/pricing.ts'), multiAfter, 'utf8')
    const multiIdx = await buildIndex(root)
    const multiChange = await buildChangeContext(multiIdx, { kind: 'git', root, baseRef: 'HEAD' })
    const multiOut = await buildReviewBrief(multiIdx, multiChange, 5000)
    expect(multiOut.brief.status).toBe('bounded')
    if (multiOut.brief.status !== 'bounded') throw new Error('expected bounded multi-function ReviewBrief')
    const multiSrc = multiOut.brief.changes.reduce((sum, row) => sum + (row.code?.length ?? 0), 0)
    expect(multiOut.brief.changes.length).toBe(2)
    expect(multiSrc / 5000).toBeGreaterThanOrEqual(REVIEW_MULTI_FUNC_5000_MIN_SOURCE_RATIO)
  })
})
