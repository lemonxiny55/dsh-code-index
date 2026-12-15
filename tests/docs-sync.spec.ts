import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyConfig, getConfig } from '../src/config.js'
import { tools } from '../src/tools.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function readRepoFile(rel: string): string {
  return readFileSync(path.join(ROOT, rel), 'utf8')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function parseMarkdownConfigTable(markdown: string): Map<string, string> {
  const rows = new Map<string, string>()
  const re = /^\|\s*`([A-Za-z][A-Za-z0-9]*)`\s*\|\s*`([^`]+)`\s*\|/gm
  for (const match of markdown.matchAll(re)) {
    rows.set(match[1]!, match[2]!)
  }
  return rows
}

function parseMarkdownToolNames(markdown: string): string[] {
  const names: string[] = []
  const re = /^\|\s*`(code_[a-z_]+)`\s*\|/gm
  for (const match of markdown.matchAll(re)) {
    names.push(match[1]!)
  }
  return names
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  const links: string[] = []
  const re = /!?\[[^\]]*\]\(([^)\s]+)\)/g
  for (const match of markdown.matchAll(re)) {
    const target = match[1]!
    if (/^(?:https?:|mailto:|#)/i.test(target)) continue
    const clean = target.split('#')[0]!
    if (clean) links.push(clean)
  }
  return links
}

describe('documentation and metadata sync', () => {
  const pkg = JSON.parse(readRepoFile('package.json')) as { version: string }
  const changelog = readRepoFile('CHANGELOG.md')
  const readmeEn = readRepoFile('README.md')
  const readmeZh = readRepoFile('README.zh.md')

  it('matches package.json version in CHANGELOG headings without stale prepared markers', () => {
    const versionHeadingRe = new RegExp(`^##\\s+${escapeRegExp(pkg.version)}\\b(.*)$`, 'm')
    const match = versionHeadingRe.exec(changelog)
    expect(match, `CHANGELOG.md is missing a heading for ${pkg.version}`).not.toBeNull()
    expect(match![1]).not.toMatch(/prepared for release|prepared, not published/i)

    // Published stable version headings must not retain stale draft suffixes.
    for (const line of changelog.split(/\r?\n/)) {
      if (!/^##\s+\d+\.\d+\.\d+\s/.test(line)) continue
      expect(line).not.toMatch(/\(prepared for release\)|\(prepared, not published\)/i)
    }
  })

  it('keeps README.md and README.zh.md config tables in sync with src/config.ts defaults', () => {
    applyConfig(undefined)
    const defaults = getConfig()
    const expectedKeys = Object.keys(defaults).sort()

    for (const [label, content] of [
      ['README.md', readmeEn],
      ['README.zh.md', readmeZh],
    ] as const) {
      const table = parseMarkdownConfigTable(content)
      expect([...table.keys()].sort(), `${label} config keys drifted from src/config.ts`).toEqual(expectedKeys)
      for (const [key, value] of Object.entries(defaults)) {
        const expectedText = Array.isArray(value) || value === '' ? JSON.stringify(value) : String(value)
        expect(table.get(key), `${label} default for ${key} drifted`).toBe(expectedText)
      }
    }
  })

  it('keeps README.md and README.zh.md tool tables in sync with src/tools.ts', () => {
    const expectedTools = tools.map((tool) => tool.name)
    expect(parseMarkdownToolNames(readmeEn)).toEqual(expectedTools)
    expect(parseMarkdownToolNames(readmeZh)).toEqual(expectedTools)
  })

  it('has no broken local relative links in README.md and README.zh.md', () => {
    for (const [label, content] of [
      ['README.md', readmeEn],
      ['README.zh.md', readmeZh],
    ] as const) {
      for (const rel of extractRelativeMarkdownLinks(content)) {
        const resolved = path.resolve(ROOT, rel)
        expect(existsSync(resolved), `${label} contains broken relative link: ${rel}`).toBe(true)
      }
    }
  })

  it('keeps AGENTS.md compact (<= 1.2 KB)', () => {
    const bytes = statSync(path.join(ROOT, 'AGENTS.md')).size
    expect(bytes).toBeLessThanOrEqual(1228)
  })
})
