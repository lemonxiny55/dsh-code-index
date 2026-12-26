/** Model-visible tools: code_index, code_symbols, code_search. */

import { defineTool } from '@deepseek-ai/dsh-tools'
import path from 'node:path'
import { buildIndexWithCache, findRepoRoot } from './buildIndex.js'
import { renderHit, searchSymbols } from './search.js'
import { rankRepoMap, renderRepoMap } from './repomap.js'
import { registerQuerySnapshot, queryRefs } from './refgraph.js'
import { findCycles, findOrphanModules } from './health.js'
import {
  buildChangeContext,
  changeContextInputFromArgs,
  renderChangeContext,
} from './change-context.js'
import { buildTaskContext, renderTaskContext } from './context.js'
import { renderContextPack, type ContextPack } from './context-pack.js'
import { getConfig, indexOptions } from './config.js'
import { canonicalRepoRoot, RepoContextManager, type RepoSessionRef } from './repo-context.js'
import {
  loadCacheRegistry,
  recordCacheAccess,
  resolveCacheLocation,
  type DshHomePathResolver,
  type ResolvedCacheLocation,
} from './store.js'
import type { RepoIndex } from './types.js'
import { indexIntegrityWarnings } from './integrity.js'
import { buildImpactXray } from './impact-xray.js'
import { buildReviewBrief } from './review-brief.js'

/** Minimal structural types for the harness surfaces we touch. */
interface ToolSessionContext {
  id?: string
  header?: { id?: string; cwd?: string }
}
interface ToolCwdContext {
  agent?: {
    session?: ToolSessionContext
  }
  session?: ToolSessionContext
  cwd?: string
}
type ToolRunExec = ToolCwdContext & { signal?: AbortSignal }

interface TextBlock {
  type: 'text'
  text: string
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

let activeRepoContexts: RepoContextManager | null = null
let activeHostDataDirResolver: DshHomePathResolver | undefined

export function activateRepoContextManager(manager: RepoContextManager | null): void {
  activeRepoContexts = manager
}

export function clearRepoContextManager(manager: RepoContextManager): void {
  if (activeRepoContexts === manager) activeRepoContexts = null
}

export function setHostDataDirResolver(resolver: DshHomePathResolver | undefined): void {
  activeHostDataDirResolver = resolver
}

export function clearHostDataDirResolver(resolver: DshHomePathResolver | undefined): void {
  if (activeHostDataDirResolver === resolver) activeHostDataDirResolver = undefined
}

export function resolveConfiguredCacheLocation(root: string): ResolvedCacheLocation {
  const cfg = getConfig()
  return resolveCacheLocation(root, {
    storageMode: cfg.storageMode,
    cacheDir: cfg.cacheDir,
    dshHomePath: activeHostDataDirResolver,
  })
}

export async function getIndex(
  root: string,
  force = false,
  session?: RepoSessionRef,
): Promise<RepoIndex> {
  if (activeRepoContexts) return registerQuerySnapshot(await activeRepoContexts.get(root, force, session))
  const canonical = await canonicalRepoRoot(root).catch(() => path.resolve(root))
  const location = resolveConfiguredCacheLocation(canonical)
  const index = await buildIndexWithCache(
    canonical,
    indexOptions(),
    location.indexesDir,
    force ? new Set(['*']) : undefined,
  )
  await recordCacheAccess(location, {
    canonicalRoot: canonical,
    index,
    sessionId: session?.sessionId,
    cwd: session?.cwd,
  }).catch(() => null)
  return index
}

export function invalidateIndexCache(): void {
  // Context ownership is scoped to plugin apply/dispose; no global snapshot survives reload.
}

function sessionRefFromExec(exec: ToolRunExec): RepoSessionRef {
  const session = exec.agent?.session ?? exec.session
  const rawId = session?.header?.id ?? session?.id
  const sessionId = typeof rawId === 'string' && rawId.trim() ? rawId.trim() : undefined
  const cwd = session?.header?.cwd ?? exec.cwd
  return { sessionId, cwd }
}

async function resolveRoot(arg: string | undefined, exec: ToolRunExec): Promise<string> {
  const cwd = exec.agent?.session?.header?.cwd ?? exec.session?.header?.cwd ?? exec.cwd
  const base = arg ?? cwd ?? process.cwd()
  const root = await findRepoRoot(base)
  if (!root) throw new Error(`no git repository found from ${path.resolve(base)}`)
  return root
}

/** Group hit rows into the search card's matches shape for UI replay. */
function hitsToSearchMeta(hits: JsonValue[]): JsonValue {
  const byFile = new Map<string, Array<{ lineNumber: number; line: string }>>()
  for (const raw of hits) {
    const hit = raw as unknown as {
      file?: string
      line?: number
      kind?: string
      name?: string
      signature?: string
    }
    if (!hit.file || typeof hit.line !== 'number') continue
    const label = `${hit.kind ?? ''} ${hit.signature || hit.name || ''}`.trim()
    const list = byFile.get(hit.file) ?? []
    list.push({ lineNumber: hit.line, line: label })
    byFile.set(hit.file, list)
  }
  return {
    shape: 'matches',
    files: [...byFile.entries()].map(([path, matches]) => ({ path, matches })),
    truncated: false,
    total: hits.length,
  }
}

/** Narrow persisted presentation metadata back into a completed search card. */
function searchCardFromMeta(meta: JsonValue | undefined):
  | {
      card: 'search'
      shape: 'matches'
      files: Array<{ path: string; matches: Array<{ lineNumber: number; line: string }> }>
      truncated: boolean
      total: number
    }
  | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const record = meta as Record<string, JsonValue>
  if (record.shape !== 'matches' || !Array.isArray(record.files)) return undefined
  const files = record.files.filter(
    (entry): entry is { path: string; matches: Array<{ lineNumber: number; line: string }> } =>
      typeof entry === 'object' && entry !== null && !Array.isArray(entry),
  )
  return {
    card: 'search',
    shape: 'matches',
    files,
    truncated: record.truncated === true,
    total: typeof record.total === 'number' ? record.total : 0,
  }
}

export const tools = [
  defineTool({
    name: 'code_index',
    description:
      'Inspect or rebuild the code index (auto-builds on first query). Returns repo path, counts, languages, and parse warnings.',
    parameters: {
      action: {
        type: 'string',
        enum: ['status', 'build'],
        description: '"status" (default) or "build" (rescan).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value: string): TextBlock[] => [{ type: 'text', text: value }],
    },
    async execute(args: { action?: string; repoRoot?: string }, exec: ToolRunExec): Promise<string> {
      try {
        const root = await resolveRoot(args.repoRoot, exec)
        const session = sessionRefFromExec(exec)
        const index = await getIndex(root, args.action === 'build', session)
        const canonical = await canonicalRepoRoot(root).catch(() => path.resolve(root))
        const location = resolveConfiguredCacheLocation(canonical)
        const registry = location.registryPath ? await loadCacheRegistry(location.registryPath) : null
        const entry = registry?.entries[location.hash]
        const linkedCount = entry?.sessionIds.length ?? 0
        const sessionLine =
          linkedCount > 0
            ? `sessions: ${linkedCount} linked${session.sessionId ? ` (current: ${session.sessionId})` : ''}`
            : session.sessionId
              ? `session: ${session.sessionId}`
              : null
        const total = index.files.reduce((n, f) => n + f.symbols.length, 0)
        const langs = new Set(index.files.map((f) => f.lang))
        return [
          `repo: ${root}`,
          `files indexed: ${index.files.length}`,
          `symbols: ${total}`,
          `languages: ${[...langs].join(', ')}`,
          `cache: ${location.cachePath} (${location.mode})`,
          ...(sessionLine ? [sessionLine] : []),
          index.files.length === 0 ? 'no supported files found' : 'index up to date',
          ...indexIntegrityWarnings(index),
        ].join('\n')
      } catch (error) {
        return `code_index: ${(error as Error).message ?? String(error)}`
      }
    },
  }),

  defineTool({
    name: 'code_symbols',
    description:
      'Filter symbols by name/path/kind/export and return sym:v1:... IDs (for code_change_context.symbols). Ranked: exported, score, caller fan-in, name.',
    parameters: {
      query: {
        type: 'string',
        description: 'Name substring (case-insensitive).',
      },
      file: {
        type: 'string',
        description: 'Relative path substring, e.g. "src/core".',
      },
      kind: {
        type: 'string',
        enum: ['function', 'method', 'class', 'interface', 'type', 'enum', 'variable', 'field'],
        description: 'Symbol kind.',
      },
      exportedOnly: {
        type: 'boolean',
        description: 'Exported symbols only.',
      },
      limit: {
        type: 'number',
        description: 'Max rows (default 50).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'array' },
      render: (_args, value: JsonValue[]): TextBlock[] =>
        value.map((v) => ({
          type: 'text' as const,
          text: `${renderHit(v as unknown as Parameters<typeof renderHit>[0])}\n  id: ${String((v as Record<string, JsonValue>).id)}`,
        })),
      presentationMeta: (_args, value) => hitsToSearchMeta(value),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: args.kind ? `List ${args.kind} symbols` : 'List symbols',
      kind: 'search',
      rawInput: { query: args.query, file: args.file, kind: args.kind },
    }),
    presentResult: (_args, result) => searchCardFromMeta(result.meta),
    async execute(
      args: {
        query?: string
        file?: string
        kind?: 'function' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'variable' | 'field'
        exportedOnly?: boolean
        limit?: number
        repoRoot?: string
      },
      exec: ToolRunExec,
    ): Promise<JsonValue[]> {
      const root = await resolveRoot(args.repoRoot, exec)
      const index = await getIndex(root, false, sessionRefFromExec(exec))
      const hits = searchSymbols(
        index,
        { query: args.query, file: args.file, kind: args.kind, exportedOnly: args.exportedOnly },
        args.limit ?? 50,
      )
      return hits as unknown as JsonValue[]
    },
  }),

  defineTool({
    name: 'code_search',
    description:
      'Ranked symbol lookup by name (exact > prefix > substring > subsequence; exported/fan-in first). No IDs; use code_symbols for IDs.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'Symbol name or fragment.',
      },
      limit: {
        type: 'number',
        description: 'Max hits (default 20).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'array' },
      render: (_args, value: JsonValue[]): TextBlock[] =>
        value.map((v) => ({
          type: 'text' as const,
          text: renderHit(v as unknown as Parameters<typeof renderHit>[0]),
        })),
      presentationMeta: (_args, value) => hitsToSearchMeta(value),
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Search "${args.query}"`,
      kind: 'search',
      rawInput: { query: args.query },
    }),
    presentResult: (_args, result) => searchCardFromMeta(result.meta),
    async execute(
      args: { query: string; limit?: number; repoRoot?: string },
      exec: ToolRunExec,
    ): Promise<JsonValue[]> {
      const root = await resolveRoot(args.repoRoot, exec)
      const index = await getIndex(root, false, sessionRefFromExec(exec))
      const hits = searchSymbols(index, { query: args.query }, args.limit ?? 20)
      return hits as unknown as JsonValue[]
    },
  }),

  defineTool({
    name: 'code_map',
    description:
      'Bounded ranked repo map (density + import PageRank). Call only if system prompt lacks a map or for another repoRoot.',
    parameters: {
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value: string): TextBlock[] => [{ type: 'text', text: value }],
    },
    async execute(args: { repoRoot?: string }, exec: ToolRunExec): Promise<string> {
      try {
        const root = await resolveRoot(args.repoRoot, exec)
        const index = await getIndex(root, false, sessionRefFromExec(exec))
        const cfg = getConfig()
        const map = renderRepoMap(
          rankRepoMap(index, { topFiles: cfg.mapTopFiles }),
          { maxChars: cfg.mapMaxChars },
        )
        if (!map) return 'no indexable symbols found in this repo'
        return map
      } catch (error) {
        return `code_index: ${(error as Error).message ?? String(error)}`
      }
    },
  }),

  defineTool({
    name: 'code_refs',
    description:
      'Trace symbol callers/callees with file:line via binding-, alias-, and re-export-aware resolution ([via: ...] provenance).',
    parameters: {
      symbol: {
        type: 'string',
        required: true,
        description: 'Symbol name (case-sensitive).',
      },
      direction: {
        type: 'string',
        enum: ['callers', 'callees', 'both'],
        description: 'Default "both".',
      },
      limit: {
        type: 'number',
        description: 'Max rows/side (default 50).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value: string): TextBlock[] => [{ type: 'text', text: value }],
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Refs ${args.symbol}`,
      kind: 'search',
      rawInput: { symbol: args.symbol, direction: args.direction },
    }),
    async execute(
      args: { symbol: string; direction?: string; limit?: number; repoRoot?: string },
      exec: ToolRunExec,
    ): Promise<string> {
      try {
        const root = await resolveRoot(args.repoRoot, exec)
        const index = await getIndex(root, false, sessionRefFromExec(exec))
        const direction = args.direction ?? 'both'
        const refs = queryRefs(index, args.symbol, args.limit ?? 50, direction)
        const count = (shown: number, total: number) => shown === total ? String(total) : `${shown} of ${total} shown`
        const lines: string[] = []

        if (refs.defs.length > 0) {
          lines.push('definitions:')
          for (const def of refs.defs) {
            lines.push(`  ${def.kind} ${def.signature || def.name} — ${def.file}:${def.line}`)
          }
        } else {
          lines.push(`no definition of "${args.symbol}" in this repo`)
        }

        if (direction === 'callers' || direction === 'both') {
          lines.push('', `callers (${count(refs.callers.length, refs.callerCount)}):`)
          if (refs.callerCount === 0) lines.push('  (none found in current index/static resolution; not proof of no callers)')
          for (const caller of refs.callers) {
            lines.push(`  ${caller.file}:${caller.line}${caller.from ? ` in ${caller.from}` : ''}${caller.via ? ` [via: ${caller.via}]` : ''}`)
          }
        }

        if (direction === 'callees' || direction === 'both') {
          lines.push('', `callees (${count(refs.callees.length, refs.calleeCount)}):`)
          if (refs.calleeCount === 0) lines.push('  (none)')
          for (const callee of refs.callees) {
            const target = callee.targets[0]
            lines.push(
              `  ${callee.name} :${callee.line}${target ? ` → ${target.file}:${target.line}` : ' (unresolved in current index; external not established)'}${callee.via ? ` [via: ${callee.via}]` : ''}`,
            )
          }
        }

        return lines.join('\n')
      } catch (error) {
        return `code_refs: ${(error as Error).message ?? String(error)}`
      }
    },
  }),

  defineTool({
    name: 'code_change_context',
    description:
      'Static change blast-radius: changed symbols, callers (where caller invokes changed symbol), import dependents, entry paths, impact, and unrun candidate tests. Defaults to working tree vs baseRef.',
    parameters: {
      outputFormat: {
        type: 'string', enum: ['text', 'xray', 'review'],
        description: '"text" (default), "review" (bounded Review Brief), or "xray" (same model text + Desktop graph; omit unless visual X-Ray requested).',
      },
      budgetChars: {
        type: 'number',
        description: 'Review only: char budget 300..20000 (default 5000).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
      diff: {
        type: 'string',
        description: 'Inline unified diff (exclusive with files/symbols); no Git runs without baseRef.',
      },
      baseRef: {
        type: 'string',
        description: 'Git base ref (default "HEAD"); baseline for deletions.',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Repo-relative changed files (exclusive with diff/symbols).',
      },
      symbols: {
        type: 'array',
        items: { type: 'string' },
        description: 'sym:v1:... IDs from code_symbols ONLY (never names or file::name); exclusive with diff/files.',
      },
      maxDepth: {
        type: 'number',
        description: 'Depth 1..6 (default 3).',
      },
      maxImpact: {
        type: 'number',
        description: 'Max caller/impact/dep rows 1..200 (default 40).',
      },
      maxPaths: {
        type: 'number',
        description: 'Max entry paths 1..50 (default 10).',
      },
      maxTests: {
        type: 'number',
        description: 'Max test rows 1..100 (default 20).',
      },
    },
    output: {
      schema: { oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] },
      render: (_args, value: JsonValue): TextBlock[] => [{ type: 'text', text: typeof value === 'string' ? value : String((value as Record<string, JsonValue>).text) }],
      presentationMeta: (_args, value): JsonValue => typeof value === 'object' && value !== null && !Array.isArray(value) ? value.xray ?? null : null,
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Change context',
      kind: 'search',
      rawInput: {
        baseRef: args.baseRef,
        files: args.files,
        symbols: args.symbols,
        diff: args.diff !== undefined ? '(inline diff)' : undefined,
      },
    }),
    async execute(
      args: {
        outputFormat?: 'text' | 'xray' | 'review'
        budgetChars?: number
        repoRoot?: string
        diff?: string
        baseRef?: string
        files?: string[]
        symbols?: string[]
        maxDepth?: number
        maxImpact?: number
        maxPaths?: number
        maxTests?: number
      },
      exec: ToolRunExec,
    ): Promise<string | Record<string, JsonValue>> {
      try {
        const root = await resolveRoot(args.repoRoot, exec)
        const index = await getIndex(root, false, sessionRefFromExec(exec))
        const input = changeContextInputFromArgs(args, root)
        const result = await buildChangeContext(index, input, {
          maxDepth: args.maxDepth,
          maxImpact: args.maxImpact,
          maxPaths: args.maxPaths,
          maxTests: args.maxTests,
        })
        if (args.outputFormat === 'review') {
          return JSON.parse(JSON.stringify(await buildReviewBrief(index, result, args.budgetChars))) as Record<string, JsonValue>
        }
        if (args.outputFormat === 'xray') {
          const xray = await buildImpactXray(index, result)
          let text = renderChangeContext(result)
          if (text.length > 24_000) {
            text = text.slice(0, 23_800).split('\n').slice(0, -1).join('\n') + '\n[X-Ray text budget reached; default text output remains available.]'
            if (xray.bounds) xray.bounds.text = true
          }
          return { text, xray: JSON.parse(JSON.stringify(xray)) as JsonValue }
        }
        return renderChangeContext(result)
      } catch (error) {
        return `code_change_context: ${(error as Error).message ?? String(error)}`
      }
    },
  }),

  defineTool({
    name: 'code_context',
    description:
      'Bounded structural context for a plain-language task: ranked source excerpts, call/import relations, Git changes, candidate tests, and gaps.',
    parameters: {
      outputFormat: {
        type: 'string', enum: ['text', 'pack'],
        description: '"text" (default); "pack" yields same model text + raw ContextPack DTO (Host API only).',
      },
      task: {
        type: 'string',
        required: true,
        description: 'Plain-language task or question.',
      },
      budgetChars: {
        type: 'number',
        description: 'Char budget 300..20000 (default 5000).',
      },
      maxFiles: {
        type: 'number',
        description: 'Max files (default 12).',
      },
      maxSymbols: {
        type: 'number',
        description: 'Max primary symbols (default 10).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }] },
      render: (_args, value: JsonValue): TextBlock[] => [{ type: 'text', text: typeof value === 'string' ? value : renderContextPack(value as unknown as ContextPack) }],
    },
    presentCall: (args) => ({
      card: 'generic',
      title: 'Task context',
      kind: 'search',
      rawInput: { task: args.task, budgetChars: args.budgetChars },
    }),
    async execute(
      args: {
        outputFormat?: 'text' | 'pack'
        task: string
        budgetChars?: number
        maxFiles?: number
        maxSymbols?: number
        repoRoot?: string
      },
      exec: ToolRunExec,
    ): Promise<string | Record<string, JsonValue>> {
      try {
        if (typeof args.task !== 'string' || args.task.trim().length === 0) {
          throw new Error('task must be a non-empty string')
        }
        const root = await resolveRoot(args.repoRoot, exec)
        const index = await getIndex(root, false, sessionRefFromExec(exec))
        const result = await buildTaskContext(index, args.task, {
          budgetChars: args.budgetChars,
          maxFiles: args.maxFiles,
          maxSymbols: args.maxSymbols,
        })
        return args.outputFormat === 'pack' ? JSON.parse(JSON.stringify(result.pack)) as Record<string, JsonValue> : renderTaskContext(result)
      } catch (error) {
        // Error diagnostics also fit the smallest normalized budget (300).
        // This bounds prose only; source bodies are never sliced.
        return `code_context: ${((error as Error).message ?? String(error)).slice(0, 240)}`
      }
    },
  }),

  defineTool({
    name: 'code_health',
    description:
      'Report import-graph cycles and orphan modules (excluding entry points and tests).',
    parameters: {
      limit: {
        type: 'number',
        description: 'Max rows per section (default 50).',
      },
      repoRoot: {
        type: 'string',
        description: 'Repo path (default: session).',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value: string): TextBlock[] => [{ type: 'text', text: value }],
    },
    presentCall: () => ({ card: 'generic', title: 'Code health', kind: 'read' }),
    async execute(args: { limit?: number; repoRoot?: string }, exec: ToolRunExec): Promise<string> {
      try {
        const root = await resolveRoot(args.repoRoot, exec)
        const index = await getIndex(root, false, sessionRefFromExec(exec))
        const limit = args.limit ?? 50
        const cycles = findCycles(index)
        const orphans = findOrphanModules(index)

        const lines = [`repo health — ${index.files.length} files`]
        lines.push('', `circular dependencies (${cycles.length}):`)
        if (cycles.length === 0) lines.push('  (none)')
        for (const cycle of cycles.slice(0, limit)) lines.push(`  ${cycle.join(' → ')}`)

        lines.push('', `orphan modules (${orphans.length}):`)
        if (orphans.length === 0) lines.push('  (none)')
        for (const orphan of orphans.slice(0, limit)) lines.push(`  ${orphan}`)

        return lines.join('\n')
      } catch (error) {
        return `code_health: ${(error as Error).message ?? String(error)}`
      }
    },
  }),
]
