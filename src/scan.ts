/** Workspace file discovery with dir exclusions and mtime tracking. */

import { readFile, readdir, stat, statfs } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import ignore from 'ignore'
import { CONFIG_BASENAMES } from './alias.js'
import type { BigIntStats } from 'node:fs'
import type { IndexOptions } from './types.js'

export const DEFAULT_EXCLUDED_DIRS = [
  'node_modules',
  'oh_modules',
  '.git',
  '.idea',
  '.vscode',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.nuxt',
  '.cache',
  'target',
  'vendor',
  '.dsh-code-index',
]

/** Language-agnostic source extensions we index. */
export const SUPPORTED_EXTS = new Set([
  '.ets',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.pyi',
  '.go',
  '.rs',
  '.java',
  '.cpp',
  '.cc',
  '.cxx',
  '.c++',
  '.hpp',
  '.hxx',
  '.hh',
  '.h',
  '.ipp',
  '.tpp',
  '.inl',
  '.c',
])

export type GitIgnoreMatcherCache = Map<string, {
  rules: string
  matcher: ReturnType<typeof ignore>
}>

type IgnoreLayer = { base: string; matcher: ReturnType<typeof ignore> }

/** Deeper ignore files take precedence; a directory probe must retain its slash. */
function ignoredByGitLayers(layers: IgnoreLayer[], relativePath: string, isDirectory: boolean): boolean {
  let ignored = false
  for (const { base, matcher } of layers) {
    const scoped = base ? path.posix.relative(base, relativePath) : relativePath
    if (!scoped || scoped === '..' || scoped.startsWith('../')) continue
    const result = matcher.test(isDirectory ? `${scoped.replace(/\/$/, '')}/` : scoped)
    if (result.ignored || result.unignored) ignored = result.ignored
  }
  return ignored
}

/** Check root and nested Git ignore rules for a repo-relative path. */
export function isGitIgnoredPath(
  root: string,
  relativePath: string,
  cache: GitIgnoreMatcherCache = new Map(),
  isDirectory = relativePath.endsWith('/'),
): boolean {
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/$/, '')
  if (!rel) return false
  const parts = rel.split('/')
  const layers: IgnoreLayer[] = []
  for (let depth = 0; depth < parts.length; depth += 1) {
    const base = parts.slice(0, depth).join('/')
    const ignoreFile = path.join(root, base, '.gitignore')
    try {
      const rules = readFileSync(ignoreFile, 'utf8')
      const previous = cache.get(ignoreFile)
      const matcher = previous?.rules === rules ? previous.matcher : ignore().add(rules)
      if (matcher !== previous?.matcher) cache.set(ignoreFile, { rules, matcher })
      layers.push({ base, matcher })
    } catch {
      cache.delete(ignoreFile)
    }
    // Reject ignored ancestors before reading their nested rules: Git cannot
    // re-include a child while its parent directory remains excluded.
    const probe = parts.slice(0, depth + 1).join('/')
    if (ignoredByGitLayers(layers, probe, depth < parts.length - 1 || isDirectory)) return true
  }
  return false
}

export interface ScannedFile {
  /** Absolute path on disk. */
  abs: string
  /** Repo-relative path (forward-slash). */
  rel: string
  mtimeMs: number
  /** Process-local, conservative content revision hint (not a persistent content hash). */
  stableRevision?: string
}

// These Linux filesystems provide inode change times updated by the kernel on write/utimes.
// Unknown, remote, layered and Windows filesystems use the verified-content fallback.
const LOCAL_FS = new Set([0x01021994, 0xef53, 0x58465342, 0x9123683e]) // tmpfs, ext, XFS, Btrfs
async function localDevice(root: string): Promise<bigint | undefined> {
  if (process.platform !== 'linux') return
  try {
    const fs = await statfs(root)
    if (LOCAL_FS.has(fs.type >>> 0)) return (await stat(root, { bigint: true })).dev
  } catch { /* no trusted identity source */ }
}

function sourceStat(st: BigIntStats, dev?: bigint): Pick<ScannedFile, 'mtimeMs' | 'stableRevision'> {
  const mtimeMs = Number(st.mtimeNs / 1_000_000_000n) * 1000 + Number(st.mtimeNs % 1_000_000_000n) / 1e6
  const now = Date.now()
  // Never promote a newly written revision during its filesystem timestamp tick, or
  // when the wall clock disagrees with the monotonic process clock. No stamp survives restart.
  const quiet = st.ctimeNs > 0n && st.ctimeNs / 1_000_000n < BigInt(now - 2000) &&
    Math.abs(now - (performance.timeOrigin + performance.now())) < 1000
  return { mtimeMs, ...(dev === st.dev && st.ino !== 0n && quiet ? {
    stableRevision: [dev, st.ino, st.size, st.ctimeNs, st.mtimeNs].join(':'),
  } : {}) }
}

export interface ScanRepoResult {
  files: ScannedFile[]
  configFiles: ScannedFile[]
}

/**
 * Recursively walk `root` and return indexed source files alongside
 * repository-local resolution config files (`tsconfig.json`, `jsconfig.json`,
 * `package.json`, `oh-package.json5`) in a single traversal.
 */
export async function scanRepoWithConfigs(
  root: string,
  options: IndexOptions = {},
): Promise<ScanRepoResult> {
  const excluded = new Set([...DEFAULT_EXCLUDED_DIRS, ...(options.excludeDirs ?? [])])
  const files: ScannedFile[] = []
  const configFiles: ScannedFile[] = []
  const device = await localDevice(root)
  const queue: Array<[string, string, IgnoreLayer[]]> = [[root, '', []]] // [absDir, relDir, inherited ignore files]

  while (queue.length) {
    const [absDir, relDir, inherited] = queue.pop()!
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      continue // unreadable dir: skip into the void
    }
    let layers = inherited
    if (entries.some(entry => entry.name === '.gitignore')) {
      try {
        const rules = await readFile(path.join(absDir, '.gitignore'), 'utf8')
        layers = [...inherited, { base: relDir, matcher: ignore().add(rules) }]
      } catch { /* ignore unreadable rules, as before */ }
    }
    const pending: Promise<void>[] = []
    for (const entry of entries) {
      const abs = path.join(absDir, entry.name)
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (excluded.has(entry.name)) continue
        if (!ignoredByGitLayers(layers, rel, true)) queue.push([abs, rel, layers])
      } else if (entry.isFile() && !ignoredByGitLayers(layers, rel, false)) {
        const isSource = SUPPORTED_EXTS.has(path.extname(entry.name).toLowerCase())
        const isConfig = CONFIG_BASENAMES.has(entry.name)
        if (!isSource && !isConfig) continue
        pending.push(stat(abs, { bigint: true }).then(st => {
          const row: ScannedFile = { abs, rel, ...sourceStat(st, device) }
          if (isSource) files.push(row)
          if (isConfig) configFiles.push(row)
        }, () => { /* deleted mid-scan */ }))
        // Bound outstanding filesystem requests even for a single very wide directory.
        if (pending.length === 16) { await Promise.all(pending); pending.length = 0 }
      }
    }
    await Promise.all(pending)
  }

  files.sort((a, b) => a.rel.localeCompare(b.rel))
  configFiles.sort((a, b) => a.rel.localeCompare(b.rel))
  return { files, configFiles }
}

/**
 * Recursively walk `root` and return indexed files, skipping excluded dir
 * components at any depth. Uses readdir with `withFileTypes` so we never
 * stat every entry; mtime comes from a targeted stat per candidate file.
 */
export async function scanRepo(
  root: string,
  options: IndexOptions = {},
): Promise<ScannedFile[]> {
  return (await scanRepoWithConfigs(root, options)).files
}
