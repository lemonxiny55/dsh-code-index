import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildIndex } from '../src/buildIndex.js'
import { extractAll, languageForFile, type LanguageId } from '../src/extract.js'
import { SUPPORTED_EXTS } from '../src/scan.js'

const SAMPLES: Record<LanguageId, { rel: string; code: string; expectedSymbol: string }> = {
  arkts: {
    rel: 'src/ark/Card.ets',
    code: '@Component\nexport struct SampleCard {\n  build() {}\n}\n',
    expectedSymbol: 'SampleCard',
  },
  typescript: {
    rel: 'src/ts/mod.ts',
    code: 'export function tsSample(x: number): number { return x + 1 }\n',
    expectedSymbol: 'tsSample',
  },
  tsx: {
    rel: 'src/ts/Component.tsx',
    code: 'export function TsxSample({ title }: { title: string }) { return <section><h1>{title}</h1></section> }\n',
    expectedSymbol: 'TsxSample',
  },
  javascript: {
    rel: 'src/js/mod.js',
    code: 'export function jsSample(x) { return x + 1 }\n',
    expectedSymbol: 'jsSample',
  },
  python: {
    rel: 'src/py/mod.py',
    code: 'def py_sample(x):\n    return x + 1\n',
    expectedSymbol: 'py_sample',
  },
  go: {
    rel: 'src/go/mod.go',
    code: 'package sample\nfunc GoSample(x int) int { return x + 1 }\n',
    expectedSymbol: 'GoSample',
  },
  rust: {
    rel: 'src/rs/mod.rs',
    code: 'pub fn rs_sample(x: u32) -> u32 { x + 1 }\n',
    expectedSymbol: 'rs_sample',
  },
  java: {
    rel: 'src/java/Sample.java',
    code: 'public class JavaSample { public int run(int x) { return x + 1; } }\n',
    expectedSymbol: 'JavaSample',
  },
  cpp: {
    rel: 'src/cpp/mod.cpp',
    code: 'class CppSample { public: int run(int x) { return x + 1; } };\n',
    expectedSymbol: 'CppSample',
  },
  c: {
    rel: 'src/c/mod.c',
    code: 'int c_sample(int x) { return x + 1; }\n',
    expectedSymbol: 'c_sample',
  },
}

function assertRepoRelativeForwardPath(filePath: string): void {
  expect(filePath.length).toBeGreaterThan(0)
  expect(filePath).not.toContain('\\')
  expect(filePath.startsWith('/')).toBe(false)
  expect(filePath.startsWith('./')).toBe(false)
  expect(/^[A-Za-z]:/.test(filePath)).toBe(false)
  expect(/(^|\/)\.\.(\/|$)/.test(filePath)).toBe(false)
}

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })),
  )
})

describe('extraction and path invariants', () => {
  it('maps every SUPPORTED_EXTS extension to a valid language and parses all languages cleanly', async () => {
    const languages = new Set<LanguageId>()
    for (const ext of SUPPORTED_EXTS) {
      const lang = languageForFile(`nested/dir/sample${ext}`)
      expect(lang, `missing languageForFile mapping for ${ext}`).not.toBeNull()
      languages.add(lang!)
    }

    // Every mapped language must have a parseable sample and produce valid symbols.
    expect([...languages].sort()).toEqual(Object.keys(SAMPLES).sort())
    for (const lang of languages) {
      const sample = SAMPLES[lang]
      const extracted = await extractAll(sample.code, lang, sample.rel)
      expect(extracted.diagnostic.status, `unexpected parse status for ${lang}`).toBe('parsed')
      expect(extracted.symbols.some((s) => s.name === sample.expectedSymbol)).toBe(true)
      for (const sym of extracted.symbols) {
        assertRepoRelativeForwardPath(sym.file)
        expect(sym.file).toBe(sample.rel)
      }
    }
  })

  it('keeps IndexedFile.path and SymbolInfo.file repo-relative with forward slashes across buildIndex', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'dsh-invariants-'))
    tempDirs.push(root)
    await mkdir(path.join(root, '.git'), { recursive: true })

    for (const sample of Object.values(SAMPLES)) {
      const abs = path.join(root, ...sample.rel.split('/'))
      await mkdir(path.dirname(abs), { recursive: true })
      await writeFile(abs, sample.code, 'utf8')
    }

    const index = await buildIndex(root)
    expect(index.files.length).toBe(Object.keys(SAMPLES).length)

    for (const file of index.files) {
      assertRepoRelativeForwardPath(file.path)
      expect(file.diagnostic?.status).toBe('parsed')
      expect(file.symbols.length).toBeGreaterThan(0)
      for (const sym of file.symbols) {
        assertRepoRelativeForwardPath(sym.file)
        expect(sym.file).toBe(file.path)
        expect(sym.id).toMatch(/^sym:v1:/)
      }
    }
  })
})
