/**
 * Change-aware context (design §3): map a git/working-tree diff (or an explicit
 * file/symbol selection) onto indexed symbols, then walk the provenance-labeled
 * reference graph to surface callers, import dependents, transitive impact,
 * entry-point paths, and likely affected tests.
 *
 * Every relation keeps the reference graph's honest label (`exact` /
 * `import-scoped` / `name-only`); a diff hunk intersecting a symbol's declared
 * line range is the only thing treated as `exact`.
 */

import path from 'node:path'
import {
  graphForQuery,
  formatResolutionVia,
  MAX_REEXPORT_DEPTH,
  type ReferenceEdge,
  type ResolutionLabel,
  type ResolutionProvenance,
} from './refgraph.js'
import { buildModuleGraph } from './health.js'
import { resolveImportDetailed, resolveImportTargets } from './repomap.js'
import { extractAll, languageForFile } from './extract.js'
import {
  parseUnifiedDiff,
  readGitFileAtRef,
  readWorkingTreeDiff,
  resolveGitRef,
  type FileChange,
} from './git-diff.js'
import type { IndexedFile, RepoIndex, SymbolId, SymbolInfo, SymbolKind } from './types.js'
import { indexIntegrityWarnings } from './integrity.js'
import { renderEvidenceSummary, summarizeEvidence, type EvidenceGap, type EvidenceSummary } from './evidence-summary.js'

/* -------------------------------------------------------------------------- */
/* Types (design §3)                                                          */
/* -------------------------------------------------------------------------- */

export type ChangeKind = 'added' | 'modified' | 'deleted' | 'renamed' | 'unclassified'

export interface ChangedSymbol {
  symbol: SymbolInfo
  change: ChangeKind
  side: 'current' | 'base'
  /** A hunk range intersecting the declaration is structural, not inferred. */
  resolution: 'exact'
  /** First intersecting changed line, used for large-declaration windows. */
  focusLine?: number
}

export interface UnmappedChange {
  file: string
  side: 'current' | 'base'
  ranges: Array<{ startLine: number; endLine: number }>
  reason: 'outside-symbol' | 'base-content-unavailable'
}

export interface ImpactHop {
  fromId: SymbolId | null
  toId: SymbolId
  callSite: ReferenceEdge['callSite']
  resolution: ResolutionLabel
  reason: ResolutionProvenance
  via?: string
  ambiguousAlias?: boolean
}

export interface ImpactRow {
  symbol: SymbolInfo
  depth: number
  via: ImpactHop
  resolution: ResolutionLabel
}

export interface SymbolPath {
  entry: SymbolInfo
  changed: SymbolInfo
  hops: ImpactHop[]
  resolution: ResolutionLabel
}

export interface ImportDependent {
  file: string
  changedFile: string
  specifier: string
  resolution: 'import-scoped'
  via?: string
  ambiguousAlias?: boolean
}

export interface AffectedTest {
  file: string
  resolution: ResolutionLabel
  reason:
    | 'changed-test'
    | 'imports-changed-file'
    | 'imports-impact-file'
    | 'references-symbol-name'
    | 'path-convention'
  distance?: number
}

export interface ChangeContextResult {
  root: string
  source: 'git' | 'diff' | 'files' | 'symbols'
  baseRef?: string
  changed: ChangedSymbol[]
  unmapped: UnmappedChange[]
  directCallers: ImpactRow[]
  importDependents: ImportDependent[]
  paths: SymbolPath[]
  impact: ImpactRow[]
  tests: AffectedTest[]
  warnings: string[]
  evidence?: EvidenceSummary
  truncated: {
    callers: boolean
    dependents: boolean
    paths: boolean
    impact: boolean
    tests: boolean
  }
}

export interface CodeChangeContextArgs {
  outputFormat?: 'text' | 'xray' | 'review'
  /** Applies only to the full Review Brief envelope; text/xray retain their contracts. */
  budgetChars?: number
  repoRoot?: string
  diff?: string
  baseRef?: string
  files?: string[]
  symbols?: SymbolId[]
  maxDepth?: number
  maxImpact?: number
  maxPaths?: number
  maxTests?: number
}

export interface ChangeContextOptions {
  maxDepth?: number
  maxImpact?: number
  maxPaths?: number
  maxTests?: number
  /** Context Pack selection hint only; does not change graph resolution/walk limits. */
  focusFiles?: readonly string[]
}

/** Normalized input: exactly one selection mode. */
export type ChangeContextInput =
  | { kind: 'git'; root: string; baseRef: string }
  | { kind: 'diff'; root: string; text: string; baseRef?: string }
  | { kind: 'files'; files: string[] }
  | { kind: 'symbols'; symbolIds: SymbolId[] }

const LABEL_STRENGTH: Record<ResolutionLabel, number> = {
  exact: 3,
  'import-scoped': 2,
  'name-only': 1,
}

const ENTRY_KINDS = new Set<SymbolKind>(['function', 'method', 'class'])
const ENTRY_FILE_RE = /(^|\/)(main|index|cli|server|app)\.[^./]+$/
const TEST_RE =
  /(^|\/)(tests?|__tests__)(\/|$)|\.(?:spec|test)\.(?:[cm]?[jt]sx?|ets)$|(^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go))$/

/** Validate flat tool args and normalize them into one input mode. */
export function changeContextInputFromArgs(
  args: Pick<CodeChangeContextArgs, 'diff' | 'baseRef' | 'files' | 'symbols'>,
  root: string,
): ChangeContextInput {
  const hasDiff = typeof args.diff === 'string' && args.diff.trim().length > 0
  const hasFiles = Array.isArray(args.files) && args.files.length > 0
  const hasSymbols = Array.isArray(args.symbols) && args.symbols.length > 0
  if ([hasDiff, hasFiles, hasSymbols].filter(Boolean).length > 1) {
    throw new Error('pass only one of diff, files, symbols')
  }
  const suppliedBaseRef =
    typeof args.baseRef === 'string' && args.baseRef.length > 0 ? args.baseRef : undefined
  if (hasDiff) {
    return suppliedBaseRef === undefined
      ? { kind: 'diff', root, text: args.diff! }
      : { kind: 'diff', root, text: args.diff!, baseRef: suppliedBaseRef }
  }
  if (hasFiles) return { kind: 'files', files: args.files!.map(requireSafePath) }
  if (hasSymbols) return { kind: 'symbols', symbolIds: [...args.symbols!] }
  return { kind: 'git', root, baseRef: suppliedBaseRef ?? 'HEAD' }
}

function requireSafePath(raw: string): string {
  const value = raw.replace(/\\/g, '/').trim()
  if (value.length === 0) throw new Error('file path must not be empty')
  if (value.startsWith('/') || /^[A-Za-z]:\//.test(value)) {
    throw new Error(`absolute file path not allowed: ${raw}`)
  }
  if (/(^|\/)\.\.(\/|$)/.test(value)) throw new Error(`path must stay inside the repo: ${raw}`)
  return value.replace(/^\.\//, '')
}

function clamp(value: number | undefined, lo: number, hi: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(hi, Math.max(lo, Math.floor(value)))
}

function weakest(labels: readonly ResolutionLabel[]): ResolutionLabel {
  let out: ResolutionLabel = 'exact'
  for (const label of labels) {
    if (LABEL_STRENGTH[label] < LABEL_STRENGTH[out]) out = label
  }
  return out
}

function symbolLabel(symbol: SymbolInfo): string {
  return `${symbol.kind} ${symbol.signature || symbol.name}`
}

/* -------------------------------------------------------------------------- */
/* Pipeline                                                                   */
/* -------------------------------------------------------------------------- */

export async function buildChangeContext(
  index: RepoIndex,
  input: ChangeContextInput,
  options: ChangeContextOptions = {},
): Promise<ChangeContextResult> {
  const maxDepth = clamp(options.maxDepth, 1, 6, 3)
  const maxImpact = clamp(options.maxImpact, 1, 200, 40)
  const maxPaths = clamp(options.maxPaths, 1, 50, 10)
  const maxTests = clamp(options.maxTests, 1, 100, 20)

  const graph = graphForQuery(index)
  const moduleGraph = buildModuleGraph(index)
  const filesByPath = new Map(index.files.map((file) => [file.path, file]))
  const fileSet = new Set(filesByPath.keys())
  const incomingCount = new Map<SymbolId, number>()
  for (const [id, edges] of graph.incoming) incomingCount.set(id, edges.length)

  const warnings: string[] = indexIntegrityWarnings(index)
  const changedByKey = new Map<string, ChangedSymbol>()
  const unmapped: UnmappedChange[] = []
  const changedFiles = new Set<string>()

  const commandRoot = input.kind === 'git' || input.kind === 'diff' ? input.root : index.root
  if (path.resolve(commandRoot) !== path.resolve(index.root)) {
    warnings.push(
      `command root ${path.resolve(commandRoot)} differs from indexed root ${index.root}; using the cached index`,
    )
  }

  const addChanged = (
    symbol: SymbolInfo,
    change: ChangeKind,
    side: ChangedSymbol['side'],
    focusLine?: number,
  ): void => {
    const key = `${side}:${symbol.id}`
    if (!changedByKey.has(key)) changedByKey.set(key, { symbol, change, side, resolution: 'exact',
      ...(focusLine === undefined ? {} : { focusLine }) })
  }

  const addUnmapped = (
    file: string,
    side: UnmappedChange['side'],
    ranges: Array<{ startLine: number; endLine: number }>,
    reason: UnmappedChange['reason'],
  ): void => {
    if (ranges.length > 0) unmapped.push({ file, side, ranges, reason })
  }

  let baseRef: string | undefined

  if (input.kind === 'files') {
    for (const filePath of input.files) {
      const file = filesByPath.get(filePath)
      if (!file) {
        warnings.push(`file not in index: ${filePath}`)
        continue
      }
      changedFiles.add(file.path)
      for (const symbol of file.symbols) addChanged(symbol, 'modified', 'current')
      if (file.symbols.length === 0) warnings.push(`no indexed symbols in changed file: ${filePath}`)
    }
  } else if (input.kind === 'symbols') {
    for (const id of input.symbolIds) {
      const symbol = graph.symbolsById.get(id)
      if (!symbol) {
        warnings.push(`symbol not in index: ${id}`)
        continue
      }
      changedFiles.add(symbol.file)
      addChanged(symbol, 'modified', 'current')
    }
  } else {
    let text: string
    if (input.kind === 'git') {
      baseRef = await resolveGitRef(input.root, input.baseRef)
      text = await readWorkingTreeDiff(input.root, baseRef)
    } else {
      text = input.text
      if (input.baseRef !== undefined) {
        try { baseRef = await resolveGitRef(input.root, input.baseRef) }
        catch { warnings.push(`baseline unavailable: ${input.baseRef}`) }
      }
    }

    const changes = parseUnifiedDiff(text).map((change) => ({
      ...change,
      oldPath: change.oldPath === null ? null : requireSafePath(change.oldPath),
      newPath: change.newPath === null ? null : requireSafePath(change.newPath),
    }))
    if (changes.length === 0) warnings.push('no changes found in the diff')

    const baseSymbolsCache = new Map<string, Promise<SymbolInfo[] | null>>()
    const readBaseSymbols = (filePath: string): Promise<SymbolInfo[] | null> => {
      const cached = baseSymbolsCache.get(filePath)
      if (cached) return cached
      const pending = (async (): Promise<SymbolInfo[] | null> => {
        if (baseRef === undefined) return null
        const content = await readGitFileAtRef(commandRoot, baseRef, filePath)
        if (content === null) return null
        const lang = languageForFile(filePath)
        if (!lang) return null
        const extracted = await extractAll(content, lang, filePath)
        if (extracted.diagnostic.status !== 'parsed') warnings.push(`base ${filePath.slice(0, 100)}: ${extracted.diagnostic.status} parse; change mapping incomplete`)
        return extracted.symbols
      })()
      baseSymbolsCache.set(filePath, pending)
      return pending
    }

    const symbolsByPath = new Map(index.files.map((file) => [file.path, file.symbols]))
    await mapDiffChanges(
      changes,
      symbolsByPath,
      addChanged,
      addUnmapped,
      changedFiles,
      readBaseSymbols,
      warnings,
    )
  }

  const changedSymbols = [...changedByKey.values()].sort(compareChanged)

  // Direct callers: incoming edges of each changed symbol.
  const callerById = new Map<SymbolId, ImpactRow>()
  for (const changed of changedSymbols) {
    for (const edge of graph.incoming.get(changed.symbol.id) ?? []) {
      if (edge.sourceId === null) continue
      const caller = graph.symbolsById.get(edge.sourceId)
      if (!caller) continue
      const row: ImpactRow = {
        symbol: caller,
        depth: 1,
        via: hopOf(edge),
        resolution: edge.resolution,
      }
      const existing = callerById.get(caller.id)
      if (!existing || LABEL_STRENGTH[row.resolution] > LABEL_STRENGTH[existing.resolution]) {
        callerById.set(caller.id, row)
      }
    }
  }
  const allCallers = [...callerById.values()].sort(compareBySymbol)

  // Transitive impact (depth >= 2), bounded by maxDepth.
  const changedIds = new Set(changedSymbols.map((changed) => changed.symbol.id))
  const impactById = new Map<SymbolId, ImpactRow>()
  {
    const depthById = new Map<SymbolId, number>()
    const strengthById = new Map<SymbolId, ResolutionLabel>()
    for (const id of changedIds) {
      depthById.set(id, 0)
      strengthById.set(id, 'exact')
    }
    let frontier = [...changedIds]
    for (let depth = 0; depth < maxDepth; depth++) {
      const next: SymbolId[] = []
      for (const id of frontier) {
        const pathStrength = strengthById.get(id) ?? 'exact'
        for (const edge of graph.incoming.get(id) ?? []) {
          if (edge.sourceId === null || changedIds.has(edge.sourceId)) continue
          const caller = graph.symbolsById.get(edge.sourceId)
          if (!caller) continue
          const cumulative = weakest([pathStrength, edge.resolution])
          const row: ImpactRow = {
            symbol: caller,
            depth: depth + 1,
            via: hopOf(edge),
            resolution: cumulative,
          }
          const seen = depthById.get(edge.sourceId)
          if (seen === undefined) {
            depthById.set(edge.sourceId, depth + 1)
            strengthById.set(edge.sourceId, cumulative)
            next.push(edge.sourceId)
            if (depth + 1 >= 2) impactById.set(edge.sourceId, row)
          } else if (seen === depth + 1) {
            const previous = strengthById.get(edge.sourceId) ?? 'exact'
            if (LABEL_STRENGTH[cumulative] > LABEL_STRENGTH[previous]) {
              strengthById.set(edge.sourceId, cumulative)
              if (depth + 1 >= 2) impactById.set(edge.sourceId, row)
            }
          }
        }
      }
      frontier = next
    }
  }
  const focusFiles = new Set(options.focusFiles ?? [])
  const focusIds = new Set<SymbolId>()
  if (focusFiles.size) {
    const impactAncestors = new Map([...allCallers, ...impactById.values()].map(row => [row.symbol.id, row]))
    for (const row of impactById.values()) if (focusFiles.has(row.symbol.file)) {
      // Keep the already discovered intermediate hops with the requested file.
      // Otherwise a generic name crowd can trim the parent and orphan its lead.
      let cursor: ImpactRow | undefined = row
      for (let depth = 0; cursor && depth < maxDepth; depth++) {
        focusIds.add(cursor.symbol.id)
        cursor = impactAncestors.get(cursor.via.toId)
      }
    }
  }
  const allImpact = [...impactById.values()].sort((a, b) =>
    Number(focusIds.has(b.symbol.id)) - Number(focusIds.has(a.symbol.id)) || compareByDepthThenSymbol(a, b))

  // Shortest reverse-call paths from entry points to each changed symbol.
  const allPaths: SymbolPath[] = []
  const pathKey = new Set<string>()
  for (const changed of changedSymbols) {
    for (const found of pathsToEntryPoints(changed.symbol, graph, incomingCount, maxDepth)) {
      const key = `${found.entry.id}\u0000${found.changed.id}`
      if (pathKey.has(key)) continue
      pathKey.add(key)
      allPaths.push(found)
    }
  }
  allPaths.sort(comparePaths)

  // Import dependents: reverse module-graph edges of each changed file (incl. alias & barrel re-exports).
  const importDependents = collectImportDependents(index, moduleGraph, fileSet, changedFiles)

  // Likely affected tests.
  const allTests = collectAffectedTests(
    index,
    moduleGraph,
    changedFiles,
    changedSymbols,
    [...allCallers, ...allImpact],
    importDependents,
  )

  const truncated = {
    callers: allCallers.length > maxImpact,
    dependents: importDependents.length > maxImpact,
    paths: allPaths.length > maxPaths,
    impact: allImpact.length > maxImpact,
    tests: allTests.length > maxTests,
  }

  const result: ChangeContextResult = {
    root: index.root,
    source: input.kind,
    ...(baseRef !== undefined ? { baseRef } : {}),
    changed: changedSymbols,
    unmapped: unmapped.sort(compareUnmapped),
    directCallers: allCallers.slice(0, maxImpact),
    importDependents: importDependents.slice(0, maxImpact),
    paths: allPaths.slice(0, maxPaths),
    impact: allImpact.slice(0, maxImpact),
    tests: allTests.slice(0, maxTests),
    warnings,
    truncated,
  }
  const gaps: EvidenceGap[] = []
  if (!changedSymbols.length) gaps.push({ kind: 'not-found', code: 'no-changed-symbols', source: 'diff-or-selection' })
  if (!allTests.length) gaps.push({ kind: 'not-found', code: 'no-test-candidates', source: 'indexed-test-discovery' })
  if (Object.values(truncated).some(Boolean)) gaps.push({ kind: 'selection-limit', code: 'analysis-row-cap', source: 'change-analysis' })
  for (const entry of result.unmapped.slice(0, 3)) gaps.push({
    kind: entry.reason === 'base-content-unavailable' ? 'unavailable' : 'not-found', code: entry.reason,
    source: entry.reason === 'base-content-unavailable' ? 'baseline-content' : 'diff-symbol-mapping', file: entry.file, side: entry.side,
  })
  const ambiguousFiles = new Set<string>()
  for (const row of [...result.directCallers, ...result.impact]) {
    if (row.via.ambiguousAlias) ambiguousFiles.add(row.via.callSite.file)
  }
  for (const pathRow of result.paths) {
    for (const hop of pathRow.hops) {
      if (hop.ambiguousAlias) ambiguousFiles.add(hop.callSite.file)
    }
  }
  for (const dependent of result.importDependents) {
    if (dependent.ambiguousAlias) ambiguousFiles.add(dependent.file)
  }
  const relevantFiles = new Set<string>([
    ...changedFiles,
    ...result.directCallers.map((r) => r.symbol.file),
    ...result.importDependents.map((d) => d.file),
    ...result.tests.map((t) => t.file),
  ])
  for (const hit of graph.ambiguousAliases) {
    if (relevantFiles.has(hit.file) || hit.candidates.some((c) => changedFiles.has(c))) {
      ambiguousFiles.add(hit.file)
    }
  }
  for (const file of [...ambiguousFiles].sort((a, b) => a.localeCompare(b))) {
    gaps.push({ kind: 'ambiguous', code: 'ambiguous-alias', source: 'alias-resolution', file })
  }
  result.evidence = summarizeEvidence(index, { graph, basis: 'change-analysis',
    seeds: changedSymbols.filter(row => row.side === 'current').map(row => row.symbol),
    resolutions: [...result.directCallers, ...result.impact, ...result.importDependents, ...result.paths].map(row => row.resolution),
    testFiles: result.tests.map(row => row.file), gaps })
  return result
}

function hopOf(edge: {
  sourceId: SymbolId | null
  targetId: SymbolId
  callSite: ReferenceEdge['callSite']
  resolution: ResolutionLabel
  provenance: ResolutionProvenance
  via?: string
  ambiguousAlias?: boolean
}): ImpactHop {
  return {
    fromId: edge.sourceId,
    toId: edge.targetId,
    callSite: { ...edge.callSite },
    resolution: edge.resolution,
    reason: edge.provenance,
    ...(edge.via ? { via: edge.via } : {}),
    ...(edge.ambiguousAlias ? { ambiguousAlias: true } : {}),
  }
}

async function mapDiffChanges(
  changes: readonly FileChange[],
  symbolsByPath: Map<string, SymbolInfo[]>,
  addChanged: (symbol: SymbolInfo, change: ChangeKind, side: ChangedSymbol['side'], focusLine?: number) => void,
  addUnmapped: (
    file: string,
    side: UnmappedChange['side'],
    ranges: Array<{ startLine: number; endLine: number }>,
    reason: UnmappedChange['reason'],
  ) => void,
  changedFiles: Set<string>,
  readBaseSymbols: (filePath: string) => Promise<SymbolInfo[] | null>,
  warnings: string[],
): Promise<void> {
  for (const change of changes) {
    const { oldPath, newPath, hunks } = change
    if (newPath) changedFiles.add(newPath)
    if (oldPath) changedFiles.add(oldPath)

    // Identity is structural, never a guessed symbol rename. Duplicate names
    // in the same scope cannot be paired reliably after an insertion.
    const identity = (symbol: SymbolInfo): string => JSON.stringify([
      symbol.kind, symbol.name, symbol.scope.map(owner => [owner.kind, owner.name]),
    ])
    const oldSymbols = oldPath === null ? [] : await readBaseSymbols(oldPath)
    const count = (symbols: readonly SymbolInfo[], symbol: SymbolInfo): number =>
      symbols.filter(candidate => identity(candidate) === identity(symbol)).length
    const currentSymbols =
      newPath !== null && change.status !== 'deleted' ? symbolsByPath.get(newPath) : undefined
    if (newPath !== null && change.status !== 'deleted') {
      const currentRanges = hunks
        .filter((hunk) => hunk.newLines > 0)
        .map((hunk) => ({
          startLine: hunk.newStart,
          endLine: hunk.newStart + Math.max(hunk.newLines, 1) - 1,
        }))
      if (currentRanges.length > 0 && currentSymbols) {
        for (const range of currentRanges) {
          for (const symbol of currentSymbols) {
            if (!intersects(symbol, range)) continue
            let classification: ChangeKind = 'unclassified'
            if (change.status === 'added') classification = 'added'
            else if (oldSymbols !== null && count(currentSymbols, symbol) === 1) {
              const matches = count(oldSymbols, symbol)
              classification = matches === 0 ? 'added' : matches === 1 ? 'modified' : 'unclassified'
            }
            addChanged(symbol, classification, 'current', Math.max(symbol.line, range.startLine))
          }
        }
        const missed = currentRanges.filter(
          (range) => !currentSymbols.some((symbol) => intersects(symbol, range)),
        )
        addUnmapped(newPath, 'current', missed, 'outside-symbol')
      } else if (currentRanges.length > 0) {
        // Changed file is absent from the cached index.
        addUnmapped(newPath, 'current', currentRanges, 'outside-symbol')
      }

      // A pure rename has no hunks, but it is still a structural change. Map
      // both sides so callers can see the old identity and the current file's
      // identity instead of receiving an empty context with only a warning.
      if (change.status === 'renamed' && hunks.length === 0) {
        for (const symbol of currentSymbols ?? []) addChanged(symbol, 'renamed', 'current')
        if (oldPath !== null) {
          const oldSymbols = await readBaseSymbols(oldPath)
          if (oldSymbols === null) {
            warnings.push(`rename baseline unavailable: ${oldPath}`)
          } else {
            for (const symbol of oldSymbols) addChanged(symbol, 'renamed', 'base')
          }
        }
      }
    }

    // Include replacement hunks too: removal of one declaration and addition
    // of another on the same line is a deletion plus an addition.
    const deletionHunks = hunks.filter((hunk) => hunk.oldLines > 0)
    if (deletionHunks.length > 0 && oldPath !== null) {
      const oldRanges = deletionHunks.map((hunk) => ({
        startLine: hunk.oldStart,
        endLine: hunk.oldStart + Math.max(hunk.oldLines, 1) - 1,
      }))
      if (oldSymbols === null) {
        addUnmapped(oldPath, 'base', oldRanges, 'base-content-unavailable')
      } else {
        for (const range of oldRanges) {
          for (const symbol of oldSymbols) {
            if (!intersects(symbol, range)) continue
            const matches = count(currentSymbols ?? [], symbol)
            if (change.status === 'deleted' || (matches === 0 && count(oldSymbols, symbol) === 1)) {
              addChanged(symbol, 'deleted', 'base', Math.max(symbol.line, range.startLine))
            } else if (matches > 1 || count(oldSymbols, symbol) > 1) {
              addChanged(symbol, 'unclassified', 'base')
            } else if (hunks.some(hunk => hunk.newLines === 0 && intersects(symbol, {
              startLine: hunk.oldStart, endLine: hunk.oldStart + hunk.oldLines - 1,
            }))) addChanged(symbol, 'modified', 'base')
          }
        }
        const missed = oldRanges.filter(
          (range) => !oldSymbols.some((symbol) => intersects(symbol, range)),
        )
        addUnmapped(oldPath, 'base', missed, 'outside-symbol')
      }
    }

    if (change.status === 'renamed' && hunks.length === 0) {
      warnings.push(`renamed with no content change: ${oldPath} -> ${newPath}`)
    }
  }
}

function intersects(symbol: SymbolInfo, range: { startLine: number; endLine: number }): boolean {
  return symbol.line <= range.endLine && symbol.endLine >= range.startLine
}

/**
 * BFS over incoming (caller) edges from `changed`; the first time an entry
 * point is reached is a shortest path. Bounded by `maxDepth` so path search
 * and transitive impact cover the same horizon.
 */
function pathsToEntryPoints(
  changed: SymbolInfo,
  graph: ReturnType<typeof graphForQuery>,
  incomingCount: Map<SymbolId, number>,
  maxDepth: number,
): SymbolPath[] {
  const isEntry = (symbol: SymbolInfo): boolean => {
    if (ENTRY_FILE_RE.test(symbol.file)) return true
    if (!symbol.exported) return false
    if (symbol.kind === 'variable') {
      return symbol.scope.length === 0 || (incomingCount.get(symbol.id) ?? 0) === 0
    }
    if (ENTRY_KINDS.has(symbol.kind)) return true
    return (incomingCount.get(symbol.id) ?? 0) === 0
  }

  const found: SymbolPath[] = []
  const depthById = new Map<SymbolId, number>([[changed.id, 0]])
  const strengthById = new Map<SymbolId, ResolutionLabel>([[changed.id, 'exact']])
  const nextEdge = new Map<SymbolId, ImpactHop>()
  const entryIds = new Set<SymbolId>()
  const queue: SymbolId[] = [changed.id]

  while (queue.length > 0) {
    const node = queue.shift()!
    const nodeDepth = depthById.get(node) ?? 0
    if (nodeDepth >= maxDepth) continue
    const nodeStrength = strengthById.get(node) ?? 'exact'
    for (const edge of graph.incoming.get(node) ?? []) {
      if (edge.sourceId === null) continue
      const candidateDepth = nodeDepth + 1
      const cumulative = weakest([nodeStrength, edge.resolution])
      const existingDepth = depthById.get(edge.sourceId)
      if (existingDepth === undefined) {
        depthById.set(edge.sourceId, candidateDepth)
        strengthById.set(edge.sourceId, cumulative)
        nextEdge.set(edge.sourceId, hopOf(edge))
        queue.push(edge.sourceId)
      } else if (existingDepth === candidateDepth) {
        const existingStrength = strengthById.get(edge.sourceId) ?? 'exact'
        if (LABEL_STRENGTH[cumulative] > LABEL_STRENGTH[existingStrength]) {
          strengthById.set(edge.sourceId, cumulative)
          nextEdge.set(edge.sourceId, hopOf(edge))
          queue.push(edge.sourceId)
        }
      }
      const entry = graph.symbolsById.get(edge.sourceId)
      if (entry && isEntry(entry)) entryIds.add(edge.sourceId)
    }
  }

  for (const entryId of entryIds) {
    const entry = graph.symbolsById.get(entryId)
    if (!entry) continue
    const hops: ImpactHop[] = []
    let cursor = entryId
    const guard = new Set<SymbolId>()
    while (cursor !== changed.id && !guard.has(cursor)) {
      guard.add(cursor)
      const hop = nextEdge.get(cursor)
      if (!hop) break
      hops.push(hop)
      cursor = hop.toId
    }
    if (cursor === changed.id && hops.length > 0) {
      found.push({
        entry,
        changed,
        hops,
        resolution: weakest(hops.map((hop) => hop.resolution)),
      })
    }
  }
  return found
}

function collectImportDependents(
  index: RepoIndex,
  moduleGraph: ReturnType<typeof buildModuleGraph>,
  fileSet: Set<string>,
  changedFiles: Set<string>,
): ImportDependent[] {
  const filesByPath = new Map(index.files.map((file) => [file.path, file]))
  const reverse = new Map<string, Set<string>>()
  for (const [from, targets] of moduleGraph.edges) {
    for (const target of targets) {
      const importers = reverse.get(target) ?? new Set<string>()
      importers.add(from)
      reverse.set(target, importers)
    }
  }

  // Deleted/renamed-away files are absent from the module graph, so resolve
  // every file's imports against a set that still contains those paths — one
  // pass total, not one pass per changed file.
  const augmented = new Set([...fileSet, ...changedFiles])

  interface BarrelExposure {
    depth: number
    exportedNames: Set<string> | '*'
    aliasVia?: 'tsconfig-path' | 'tsconfig-baseurl' | 'package-exports' | 'oh-package'
    ambiguousAlias: boolean
  }

  interface ReverseReexportEdge {
    barrelFile: string
    exportedBindings: Array<{ imported: string; local: string }> | '*'
    aliasVia?: 'tsconfig-path' | 'tsconfig-baseurl' | 'package-exports' | 'oh-package'
    ambiguousAlias: boolean
  }

  const reverseReexports = new Map<string, ReverseReexportEdge[]>()
  for (const file of index.files) {
    for (const info of file.importDetails ?? []) {
      if (info.kind !== 'reexport') continue
      const resolved = resolveImportDetailed(info.specifier, file.path, augmented, index.resolution)
      const targets = resolved.targets ?? (resolved.target ? [resolved.target] : [])
      if (targets.length === 0) continue
      const aliasVia =
        resolved.via && resolved.via !== 'relative' && resolved.via !== 'suffix-fallback'
          ? resolved.via
          : undefined
      const wildcard =
        info.bindings.length === 0 || info.bindings.some((b) => b.kind === 'glob')
      const exportedBindings: ReverseReexportEdge['exportedBindings'] = wildcard
        ? '*'
        : info.bindings
            .filter((b) => b.imported && b.imported !== '*')
            .map((b) => ({ imported: b.imported!, local: b.local }))
      for (const target of targets) {
        const list = reverseReexports.get(target) ?? []
        list.push({
          barrelFile: file.path,
          exportedBindings,
          aliasVia,
          ambiguousAlias: Boolean(resolved.ambiguous),
        })
        reverseReexports.set(target, list)
      }
    }
  }

  let reverseImports: Map<string, Set<string>> | null = null
  const reverseImportIndex = (): Map<string, Set<string>> => {
    if (reverseImports) return reverseImports
    const map = new Map<string, Set<string>>()
    for (const file of index.files) {
      for (const info of file.importDetails ?? []) {
        for (const target of resolveImportTargets(info.specifier, file.path, augmented, index.resolution)) {
          const importers = map.get(target) ?? new Set<string>()
          importers.add(file.path)
          map.set(target, importers)
        }
      }
    }
    reverseImports = map
    return map
  }

  const dependents: ImportDependent[] = []
  const seen = new Set<string>()
  for (const changedFile of [...changedFiles].sort((a, b) => a.localeCompare(b))) {
    const importers = new Set(reverse.get(changedFile) ?? [])
    let resolutionSet = fileSet
    if (!fileSet.has(changedFile)) {
      resolutionSet = augmented
      for (const importerPath of reverseImportIndex().get(changedFile) ?? []) {
        importers.add(importerPath)
      }
    }
    for (const importerPath of [...importers].sort((a, b) => a.localeCompare(b))) {
      const importer = filesByPath.get(importerPath)
      if (!importer) continue
      const match = specifierMatchFor(importer, changedFile, resolutionSet, index.resolution)
      if (match === null) continue
      const key = `${importerPath}\u0000${changedFile}\u0000${match.specifier}`
      if (seen.has(key)) continue
      seen.add(key)
      dependents.push({
        file: importerPath,
        changedFile,
        specifier: match.specifier,
        resolution: 'import-scoped',
        ...(match.via ? { via: match.via } : {}),
        ...(match.ambiguousAlias ? { ambiguousAlias: true } : {}),
      })
    }

    // Reverse barrel traversal (depth <= MAX_REEXPORT_DEPTH, cycle-safe)
    const barrelReach = new Map<string, BarrelExposure>()
    const queue: Array<{
      file: string
      depth: number
      exportedNames: Set<string> | '*'
      aliasVia?: 'tsconfig-path' | 'tsconfig-baseurl' | 'package-exports' | 'oh-package'
      ambiguousAlias: boolean
    }> = []

    const initialExposed = (bindings: ReverseReexportEdge['exportedBindings']): Set<string> | '*' =>
      bindings === '*' ? '*' : new Set(bindings.map((b) => b.local))

    const propagateExposed = (
      inner: Set<string> | '*',
      outer: ReverseReexportEdge['exportedBindings'],
    ): Set<string> | '*' => {
      if (outer === '*') return inner === '*' ? '*' : new Set(inner)
      const out = new Set<string>()
      for (const b of outer) {
        if (inner === '*' || inner.has(b.imported)) out.add(b.local)
      }
      return out
    }

    for (const edge of reverseReexports.get(changedFile) ?? []) {
      if (edge.barrelFile === changedFile) continue
      const exposed = initialExposed(edge.exportedBindings)
      if (exposed !== '*' && exposed.size === 0) continue
      queue.push({
        file: edge.barrelFile,
        depth: 1,
        exportedNames: exposed,
        aliasVia: edge.aliasVia,
        ambiguousAlias: edge.ambiguousAlias,
      })
    }

    const visitedBarrels = new Set<string>([changedFile])
    while (queue.length > 0) {
      const current = queue.shift()!
      const prev = barrelReach.get(current.file)
      if (prev && prev.depth <= current.depth) {
        if (prev.exportedNames !== '*') {
          if (current.exportedNames === '*') prev.exportedNames = '*'
          else for (const name of current.exportedNames) prev.exportedNames.add(name)
        }
        continue
      }
      barrelReach.set(current.file, {
        depth: current.depth,
        exportedNames:
          current.exportedNames === '*' ? '*' : new Set(current.exportedNames),
        aliasVia: current.aliasVia,
        ambiguousAlias: current.ambiguousAlias,
      })
      if (current.depth >= MAX_REEXPORT_DEPTH || visitedBarrels.has(current.file)) continue
      visitedBarrels.add(current.file)

      for (const nextEdge of reverseReexports.get(current.file) ?? []) {
        if (nextEdge.barrelFile === changedFile || visitedBarrels.has(nextEdge.barrelFile)) continue
        const nextExposed = propagateExposed(current.exportedNames, nextEdge.exportedBindings)
        if (nextExposed !== '*' && nextExposed.size === 0) continue
        queue.push({
          file: nextEdge.barrelFile,
          depth: current.depth + 1,
          exportedNames: nextExposed,
          aliasVia: nextEdge.aliasVia ?? current.aliasVia,
          ambiguousAlias: current.ambiguousAlias || nextEdge.ambiguousAlias,
        })
      }
    }

    for (const [barrelFile, exposure] of barrelReach) {
      const barrelImporters = new Set(reverse.get(barrelFile) ?? [])
      for (const importerPath of [...barrelImporters].sort((a, b) => a.localeCompare(b))) {
        if (importerPath === changedFile) continue
        const importer = filesByPath.get(importerPath)
        if (!importer) continue
        for (const info of importer.importDetails ?? []) {
          if (info.kind === 'reexport') continue
          const resolved = resolveImportDetailed(
            info.specifier,
            importer.path,
            resolutionSet,
            index.resolution,
          )
          const targets = resolved.targets ?? (resolved.target ? [resolved.target] : [])
          if (!targets.includes(barrelFile)) continue

          const overlaps =
            exposure.exportedNames === '*' ||
            info.bindings.length === 0 ||
            info.bindings.some(
              (b) =>
                b.kind === 'namespace' ||
                b.kind === 'glob' ||
                b.kind === 'default' ||
                (b.imported !== null &&
                  exposure.exportedNames !== '*' &&
                  exposure.exportedNames.has(b.imported)),
            )
          if (!overlaps) continue

          const importerAlias =
            resolved.via && resolved.via !== 'relative' && resolved.via !== 'suffix-fallback'
              ? resolved.via
              : undefined
          const via = formatResolutionVia(importerAlias ?? exposure.aliasVia, exposure.depth)
          const key = `${importerPath}\u0000${changedFile}\u0000${info.specifier}`
          if (seen.has(key)) continue
          seen.add(key)
          dependents.push({
            file: importerPath,
            changedFile,
            specifier: info.specifier,
            resolution: 'import-scoped',
            ...(via ? { via } : {}),
            ...(exposure.ambiguousAlias || resolved.ambiguous ? { ambiguousAlias: true } : {}),
          })
        }
      }
    }
  }
  return dependents.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.changedFile.localeCompare(b.changedFile) ||
      a.specifier.localeCompare(b.specifier),
  )
}

function specifierMatchFor(
  file: IndexedFile,
  target: string,
  fileSet: Set<string>,
  resolution: RepoIndex['resolution'],
): { specifier: string; via?: string; ambiguousAlias?: boolean } | null {
  for (const info of file.importDetails ?? []) {
    if (info.kind === 'reexport') continue
    const detailed = resolveImportDetailed(info.specifier, file.path, fileSet, resolution)
    const targets = detailed.targets ?? (detailed.target ? [detailed.target] : [])
    if (targets.includes(target)) {
      const via = formatResolutionVia(detailed.via, 0)
      return {
        specifier: info.specifier,
        ...(via ? { via } : {}),
        ...(detailed.ambiguous ? { ambiguousAlias: true } : {}),
      }
    }
  }
  for (const spec of file.imports ?? []) {
    const detailed = resolveImportDetailed(spec, file.path, fileSet, resolution)
    const targets = detailed.targets ?? (detailed.target ? [detailed.target] : [])
    if (targets.includes(target)) {
      const via = formatResolutionVia(detailed.via, 0)
      return {
        specifier: spec,
        ...(via ? { via } : {}),
        ...(detailed.ambiguous ? { ambiguousAlias: true } : {}),
      }
    }
  }
  return null
}

const TEST_RANK: Record<AffectedTest['reason'], number> = {
  'changed-test': 0,
  'imports-changed-file': 1,
  'imports-impact-file': 2,
  'references-symbol-name': 3,
  'path-convention': 4,
}

/** Also usable on a clean tree: primary declarations are the test seeds. */
export function collectSeedTests(index: RepoIndex, seeds: readonly SymbolInfo[]): AffectedTest[] {
  const moduleGraph = buildModuleGraph(index)
  const changedFiles = new Set(seeds.map((seed) => seed.file))
  const fileSet = new Set(index.files.map((file) => file.path))
  const importDependents = collectImportDependents(index, moduleGraph, fileSet, changedFiles)
  return collectAffectedTests(
    index,
    moduleGraph,
    changedFiles,
    seeds.map((symbol) => ({ symbol, side: 'current', change: 'unclassified', resolution: 'exact' })),
    [],
    importDependents,
  )
}

function collectAffectedTests(
  index: RepoIndex,
  moduleGraph: ReturnType<typeof buildModuleGraph>,
  changedFiles: Set<string>,
  changedSymbols: readonly ChangedSymbol[],
  impactRows: readonly ImpactRow[],
  importDependents: readonly ImportDependent[] = [],
): AffectedTest[] {
  const changedNames = new Set(changedSymbols.map((changed) => changed.symbol.name))
  const impactFileDepth = new Map<string, number>()
  for (const row of impactRows) {
    const previous = impactFileDepth.get(row.symbol.file)
    if (previous === undefined || row.depth < previous) {
      impactFileDepth.set(row.symbol.file, row.depth)
    }
  }
  const dependentTestFiles = new Set(importDependents.map((dep) => dep.file))
  const changedStems = new Set([...changedFiles].map(pathStem))

  const tests: AffectedTest[] = []
  for (const file of index.files) {
    if (!TEST_RE.test(file.path)) continue
    const imports = moduleGraph.edges.get(file.path) ?? new Set<string>()

    if (changedFiles.has(file.path)) {
      tests.push({ file: file.path, resolution: 'exact', reason: 'changed-test', distance: 0 })
      continue
    }

    const changedImport = [...imports].find(
      (target) => changedFiles.has(target) && target !== file.path,
    )
    if (changedImport !== undefined || dependentTestFiles.has(file.path)) {
      tests.push({
        file: file.path,
        resolution: 'import-scoped',
        reason: 'imports-changed-file',
        distance: 1,
      })
      continue
    }

    const impactImports = [...imports]
      .filter((target) => impactFileDepth.has(target))
      .sort((a, b) => (impactFileDepth.get(a) ?? 0) - (impactFileDepth.get(b) ?? 0))
    if (impactImports.length > 0) {
      tests.push({
        file: file.path,
        resolution: 'import-scoped',
        reason: 'imports-impact-file',
        distance: impactFileDepth.get(impactImports[0]!) ?? 2,
      })
      continue
    }

    if ((file.calls ?? []).some((call) => changedNames.has(call.name))) {
      tests.push({
        file: file.path,
        resolution: 'name-only',
        reason: 'references-symbol-name',
        distance: 1,
      })
      continue
    }

    if (changedStems.has(pathStem(file.path))) {
      tests.push({ file: file.path, resolution: 'name-only', reason: 'path-convention' })
    }
  }

  return tests.sort(
    (a, b) =>
      TEST_RANK[a.reason] - TEST_RANK[b.reason] ||
      (a.distance ?? Number.MAX_SAFE_INTEGER) - (b.distance ?? Number.MAX_SAFE_INTEGER) ||
      a.file.localeCompare(b.file),
  )
}

/** Basename stem with test markers removed (`a/foo.test.ts` -> `foo`). */
function pathStem(filePath: string): string {
  const base = filePath.split('/').pop() ?? filePath
  return base
    .replace(/\.[A-Za-z0-9]+$/, '')
    .replace(/\.(?:test|spec)$/, '')
    .replace(/^test_/, '')
    .replace(/_test$/, '')
}

function compareChanged(a: ChangedSymbol, b: ChangedSymbol): number {
  return (
    a.side.localeCompare(b.side) ||
    a.symbol.file.localeCompare(b.symbol.file) ||
    a.symbol.line - b.symbol.line ||
    a.symbol.id.localeCompare(b.symbol.id)
  )
}

function compareBySymbol(a: ImpactRow, b: ImpactRow): number {
  return (
    a.symbol.file.localeCompare(b.symbol.file) ||
    a.symbol.line - b.symbol.line ||
    a.symbol.id.localeCompare(b.symbol.id)
  )
}

function compareByDepthThenSymbol(a: ImpactRow, b: ImpactRow): number {
  return (
    a.depth - b.depth ||
    LABEL_STRENGTH[b.resolution] - LABEL_STRENGTH[a.resolution] ||
    compareBySymbol(a, b)
  )
}

function comparePaths(a: SymbolPath, b: SymbolPath): number {
  return (
    a.entry.file.localeCompare(b.entry.file) ||
    a.entry.line - b.entry.line ||
    a.changed.file.localeCompare(b.changed.file) ||
    a.changed.line - b.changed.line ||
    a.entry.id.localeCompare(b.entry.id)
  )
}

function compareUnmapped(a: UnmappedChange, b: UnmappedChange): number {
  return a.file.localeCompare(b.file) || a.side.localeCompare(b.side)
}

/* -------------------------------------------------------------------------- */
/* Renderer                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * Render the result as fixed skeleton sections. Section headers and warnings
 * are always kept; rows are trimmed to the final character cap, which then
 * appends an explicit truncation line.
 */
export function renderChangeContext(result: ChangeContextResult, maxChars = 12_000): string {
  const sections: Array<{ title: string; rows: string[] }> = [
    {
      title: 'CHANGED',
      rows: result.changed.map(
        (changed) =>
          `${changed.change} ${changed.side === 'base' ? 'base ' : ''}${symbolLabel(changed.symbol)} ${changed.symbol.file}:${changed.symbol.line} [${changed.resolution}]`,
      ),
    },
    {
      title: 'DIRECT CALLERS',
      rows: result.directCallers.map(
        (row) =>
          `${symbolLabel(row.symbol)} ${row.symbol.file}:${row.symbol.line} (called at ${row.via.callSite.file}:${row.via.callSite.line}) [${row.resolution}${row.via.via ? `; via: ${row.via.via}` : ''}]`,
      ),
    },
    {
      title: 'IMPORT DEPENDENTS',
      rows: result.importDependents.map(
        (dependent) =>
          `${dependent.file} imports ${dependent.changedFile} ('${dependent.specifier}') [${dependent.resolution}${dependent.via ? `; via: ${dependent.via}` : ''}]`,
      ),
    },
    {
      title: 'SHORTEST PATHS TO ENTRY POINTS',
      rows: result.paths.map(
        (symbolPath) =>
          `${symbolPath.entry.file}:${symbolPath.entry.line} ${symbolLabel(symbolPath.entry)} → ${symbolPath.changed.file}:${symbolPath.changed.line} ${symbolLabel(symbolPath.changed)} (${symbolPath.hops.length} hop(s)) [${symbolPath.resolution}]`,
      ),
    },
    {
      title: 'TRANSITIVE IMPACT',
      rows: result.impact.map(
        (row) =>
          `depth ${row.depth}: ${symbolLabel(row.symbol)} ${row.symbol.file}:${row.symbol.line} (reached via ${row.via.callSite.file}:${row.via.callSite.line}) [${row.resolution}${row.via.via ? `; via: ${row.via.via}` : ''}]`,
      ),
    },
    {
      title: 'LIKELY AFFECTED TESTS',
      rows: result.tests.map(
        (test) =>
          `${test.file} (candidate; not run; coverage unverified; ${test.reason}${test.distance !== undefined ? `, distance ${test.distance}` : ''}) [${test.resolution}]`,
      ),
    },
    {
      title: 'UNMAPPED',
      rows: result.unmapped.map(
        (entry) =>
          `${entry.file} ${entry.side} lines ${entry.ranges.map((range) => `${range.startLine}-${range.endLine}`).join(', ')} (${entry.reason})`,
      ),
    },
  ]

  const summary = `change context — source: ${result.source}${
    result.baseRef !== undefined ? ` (base ${result.baseRef})` : ''
  }: ${result.changed.length} changed symbol(s)`
  const warningLines = result.warnings.map((warning) => `- ${warning}`)
  let evidenceText = result.evidence ? renderEvidenceSummary(result.evidence) : ''

  const render = (kept: readonly number[]): string => {
    const lines: string[] = [summary]
    sections.forEach((section, index) => {
      if (section.rows.length === 0) {
        lines.push(`${section.title}: ${section.title === 'DIRECT CALLERS' ? '(none found in current indexed static scope)' : '(none)'}`)
        return
      }
      lines.push(`${section.title}:`)
      const take = kept[index] ?? 0
      for (let row = 0; row < take; row++) lines.push(`  ${section.rows[row]}`)
      if (take < section.rows.length) lines.push(`  … (${section.rows.length - take} more)`)
    })
    if (evidenceText) lines.push(evidenceText)
    lines.push('WARNINGS:')
    if (warningLines.length === 0) lines.push('  (none)')
    else for (const warning of warningLines) lines.push(`  ${warning}`)
    return lines.join('\n')
  }

  const flattened: Array<{ section: number; text: string }> = []
  sections.forEach((section, index) => {
    section.rows.forEach((text) => flattened.push({ section: index, text }))
  })

  const countsFor = (count: number): number[] => {
    const kept = sections.map(() => 0)
    for (let index = 0; index < count; index++) kept[flattened[index]!.section]!++
    return kept
  }

  const total = flattened.length
  // Keep the existing minimum skeleton at small caps; summary details are
  // optional and charged before row selection, never appended outside the cap.
  if (render(countsFor(0)).length > maxChars) evidenceText = ''
  const full = render(sections.map((section) => section.rows.length))
  if (full.length <= maxChars) return full

  const truncationNote =
    '\n… truncated rows to fit the character cap (raise maxChars or narrow the change)'
  const headerOnly = render(countsFor(0))
  if (headerOnly.length > maxChars) {
    throw new Error(
      `maxChars ${maxChars} is below the renderer minimum ${headerOnly.length} (section headers and warnings cannot be kept)`,
    )
  }
  if (headerOnly.length + truncationNote.length > maxChars) return headerOnly

  const fits = (count: number): boolean =>
    render(countsFor(count)).length + truncationNote.length <= maxChars

  let lo = 0
  let hi = total
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid - 1
  }

  let out = render(countsFor(lo))
  if (lo < total) out += truncationNote
  return out
}
