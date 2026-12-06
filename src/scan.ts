/** Workspace file discovery with dir exclusions and mtime tracking. */

import { readFile, readdir, stat } from 'node:fs/promises'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ignore from 'ignore'
import { CONFIG_BASENAMES } from './alias.js'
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
  mtimeMs: number
  size: number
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
      const fileStat = statSync(ignoreFile)
      const previous = cache.get(ignoreFile)
      let matcher = previous?.matcher
      if (!previous || previous.mtimeMs !== fileStat.mtimeMs || previous.size !== fileStat.size) {
        matcher = ignore().add(readFileSync(ignoreFile, 'utf8'))
        cache.set(ignoreFile, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, matcher })
      }
      if (matcher) layers.push({ base, matcher })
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
  const queue: Array<[string, string, IgnoreLayer[]]> = [[root, '', []]] // [absDir, relDir, inherited ignore files]

  while (queue.length) {
    const [absDir, relDir, inherited] = queue.pop()!
    let layers = inherited
    try {
      const rules = await readFile(path.join(absDir, '.gitignore'), 'utf8')
      layers = [...inherited, { base: relDir, matcher: ignore().add(rules) }]
    } catch {
      // Missing or unreadable ignore file does not prevent indexing.
    }
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch {
      continue // unreadable dir: skip into the void
    }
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
        try {
          const st = await stat(abs)
          const row: ScannedFile = { abs, rel, mtimeMs: st.mtimeMs }
          if (isSource) files.push(row)
          if (isConfig) configFiles.push(row)
        } catch {
          // race: file deleted mid-scan — ignore
        }
      }
    }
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
