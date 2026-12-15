import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import { createRequire } from 'node:module'
import path from 'node:path'
import semver from 'semver'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const packageJson = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
const npm = 'npm'

function shellQuote(value) {
  return /[\s"]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value
}

function run(command, args, cwd) {
  if (command === npm && process.env.CIX_NPM_CLI) return execFileSync(process.execPath, [process.env.CIX_NPM_CLI, ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'],
  })
  const invocation = [command, ...args].map(shellQuote).join(' ')
  const commandArgs = process.platform === 'win32'
    ? ['/d', '/s', '/c', invocation]
    : args
  const executable = process.platform === 'win32' ? process.env.ComSpec ?? 'cmd.exe' : command
  const executableArgs = process.platform === 'win32' ? commandArgs : args
  return execFileSync(executable, executableArgs, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

function parseJsonArrayOutput(output, command) {
  const text = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== '[') continue
    let depth = 0
    let inString = false
    let escaped = false
    for (let index = start; index < text.length; index += 1) {
      const char = text[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') {
        inString = true
        continue
      }
      if (char === '[') depth += 1
      else if (char === ']') {
        depth -= 1
        if (depth === 0) {
          try {
            const parsed = JSON.parse(text.slice(start, index + 1))
            if (Array.isArray(parsed)) return parsed
          } catch {
            break
          }
        }
      }
    }
  }
  throw new Error(`${command} did not return a JSON array`)
}

// A release gate can reuse one immutable candidate across Node versions.
const suppliedTarball = process.argv[2] ? path.resolve(process.argv[2]) : null
// Exercise a selected host version against the same immutable candidate.
const toolsVersion = process.argv[3] ?? '0.2.1-rc.3'
const toolsRange = packageJson.peerDependencies['@deepseek-ai/dsh-tools']
assert.ok(semver.satisfies(toolsVersion, toolsRange, { includePrerelease: true }), 'smoke requires a DSH tools version matching the peer range')
assert.ok(semver.satisfies(toolsVersion, toolsRange), 'smoke requires normal npm prerelease peer compatibility')
const packed = suppliedTarball ? null : parseJsonArrayOutput(run(npm, ['pack', '--ignore-scripts', '--json'], root), 'npm pack')
if (packed) assert.equal(packed.length, 1, 'npm pack must produce exactly one artifact')
const tarball = suppliedTarball ?? path.resolve(root, packed[0].filename)
const listed = suppliedTarball
  ? new Set(run('tar', ['-tzf', tarball], root).trim().split(/\r?\n/).map(file => file.replace(/^package\//, '')))
  : new Set(packed[0].files.map((file) => file.path))
const expectedFiles = [
  'package.json',
  'README.md',
  'README.zh.md',
  'CHANGELOG.md',
  'LICENSE',
  'cordis.patch.yml',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/client.js',
  'grammars/tree-sitter-arkts.wasm',
  'grammars/ARKTS-LICENSE',
  'grammars/README.md',
  'scripts/fix-wsl-links.mjs',
  'scripts/release-smoke.mjs',
]
for (const file of expectedFiles) assert.ok(listed.has(file), `tarball is missing ${file}`)

const smokeDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-code-index-release-'))
const smokeDshHome = path.join(smokeDir, 'dsh-home')
const previousDshHome = process.env.DSH_HOME
process.env.DSH_HOME = smokeDshHome
let nativeCalls = 0
try {
  run(npm, ['init', '--yes'], smokeDir)
  console.log('smoke fixture: normal npm peer resolution; no force or legacy-peer-deps')
  const isV03 = semver.gte(toolsVersion, '0.3.0-0')
  const batchRuntime = semver.gte(toolsVersion, '0.2.2-rc.1')
  const extraDeps = isV03
    ? [`@deepseek-ai/dsh-home-paths@${toolsVersion}`]
    : batchRuntime
      ? [`@deepseek-ai/dsh-tool-executor-native@${toolsVersion}`]
      : []
  run(npm, ['install', '--ignore-scripts', '--no-save', tarball, `@deepseek-ai/dsh-tools@${toolsVersion}`, ...extraDeps], smokeDir)

  const installedPackage = JSON.parse(
    readFileSync(path.join(smokeDir, 'node_modules', packageJson.name, 'package.json'), 'utf8'),
  )
  assert.equal(installedPackage.version, packageJson.version)
  assert.equal(installedPackage.main, './dist/index.js')
  assert.equal(installedPackage.exports['.'].default, './dist/index.js')
  assert.match(installedPackage.engines.node, />=22/)
  assert.equal(installedPackage.license, 'MIT')
  const installedTools = JSON.parse(readFileSync(path.join(smokeDir, 'node_modules', '@deepseek-ai', 'dsh-tools', 'package.json'), 'utf8'))
  assert.equal(installedTools.version, toolsVersion, 'consumer must use the selected DSH tools version')

  const consumerRequire = createRequire(path.join(smokeDir, 'package.json'))
  const hostDshHomePath = isV03
    ? (await import(pathToFileURL(consumerRequire.resolve('@deepseek-ai/dsh-home-paths')).href)).dshHomePath
    : undefined

  const plugin = await import(
    pathToFileURL(path.join(smokeDir, 'node_modules', packageJson.name, 'dist', 'index.js')).href,
  )
  const registered = []
  const disposers = []
  const ctx = {
    effect(effect) {
      const disposer = effect()
      if (typeof disposer === 'function') disposers.push(disposer)
    },
    get(serviceName) {
      if (serviceName === 'dshHomePath') return hostDshHomePath
      return undefined
    },
    tools: {
      register(tool) {
        registered.push(tool.name)
        return () => {}
      },
    },
    systemPrompt: { section: () => () => {} },
  }
  plugin.apply(ctx, { autoInject: false, codeHealth: true })
  assert.deepEqual(registered, [
    'code_index',
    'code_symbols',
    'code_search',
    'code_map',
    'code_refs',
    'code_change_context',
    'code_context',
    'code_health',
  ])

  const exec = { agent: { session: { header: { id: 'smoke-session-1', cwd: root } } } }
  const tools = new Map(plugin.tools.map((tool) => [tool.name, tool]))
  const invoke = (name, args) => tools.get(name).execute(args, exec)
  const status = await invoke('code_index', { action: 'build', repoRoot: root })
  assert.match(status, /files indexed:/)
  assert.match(status, /\(dsh-data\)/)
  assert.match(status, /smoke-session-1/)
  assert.ok(existsSync(path.join(smokeDshHome, 'data', 'code-index', 'registry.json')), 'registry.json must be created under DSH_HOME/data/code-index')
  assert.ok(Array.isArray(await invoke('code_symbols', { limit: 2, repoRoot: root })))
  assert.ok(Array.isArray(await invoke('code_search', { query: 'buildIndex', repoRoot: root })))
  assert.match(await invoke('code_map', { repoRoot: root }), /repo map|no indexable symbols/)
  assert.match(await invoke('code_refs', { symbol: 'buildIndex', repoRoot: root }), /definitions:|no definition/)
  assert.match(
    await invoke('code_change_context', { files: ['src/index.ts'], repoRoot: root }),
    /CHANGED:/,
  )
  assert.match(
    await invoke('code_context', {
      task: 'How does plugin loading work?',
      repoRoot: root,
      budgetChars: 5_000,
    }),
    /Task context|Primary symbols:/,
  )
  const contextPack = await invoke('code_context', {
    task: 'Explain buildIndex', repoRoot: root, budgetChars: 5000, outputFormat: 'pack',
  })
  assert.equal(contextPack.version, 1)
  assert.ok(contextPack.items.some(item => item.kind === 'primary' && item.name === 'buildIndex'))
  assert.ok(contextPack.items.some(item => item.code !== undefined))
  assert.ok(JSON.stringify(contextPack).length <= 5000)
  const evidenceRoot = path.join(smokeDir, 'evidence')
  mkdirSync(path.join(evidenceRoot, '.git'), { recursive: true })
  writeFileSync(path.join(evidenceRoot, 'core.ts'), 'export function lonelyMarker() { return 7 }\n')
  for (const budgetChars of [300, 500, 5000]) {
    const args = { repoRoot: evidenceRoot, task: '定位 lonelyMarker 的实现，不要修改代码', budgetChars }
    const pack = await invoke('code_context', { ...args, outputFormat: 'pack' })
    const text = await invoke('code_context', args)
    assert.equal(pack.version, 1)
    assert.ok(JSON.stringify(pack).length <= budgetChars)
    assert.ok(text.length <= budgetChars)
    assert.equal(text, plugin.renderContextPack(pack))
    if (budgetChars === 5000) {
      assert.equal(pack.evidence.scope, 'indexed-static-only')
      assert.equal(pack.evidence.tests.verification, 'not-run')
      assert.equal(pack.evidence.callers.zero[0].name, 'lonelyMarker')
      assert.match(text, /not proof of no callers/)
    }
  }
  assert.match(await invoke('code_refs', { repoRoot: evidenceRoot, symbol: 'lonelyMarker' }), /not proof of no callers/)
  assert.match(await invoke('code_change_context', { repoRoot: evidenceRoot, files: ['core.ts'] }), /Evidence \(indexed static scope/)
  assert.match(await invoke('code_health', { repoRoot: root }), /repo health/)

  // Issue #2 must also be fixed in the installed tarball, not just TS sources.
  const whitelistRoot = path.join(smokeDir, 'whitelist-repo')
  for (const dir of ['.git', 'src', 'extensions/keep', 'extensions/other']) {
    mkdirSync(path.join(whitelistRoot, dir), { recursive: true })
  }
  writeFileSync(path.join(whitelistRoot, '.gitignore'), '/extensions/*\n!/extensions/keep/\n!/extensions/keep/**\n')
  writeFileSync(path.join(whitelistRoot, 'src/control.ts'), 'export function CONTROL_MARKER_fn() { return 3 }\n')
  writeFileSync(path.join(whitelistRoot, 'extensions/keep/kept.ts'), 'export function KEPT_MARKER_fn() { return 1 }\n')
  writeFileSync(path.join(whitelistRoot, 'extensions/other/skip.ts'), 'export function SKIPPED_fn() { return 2 }\n')
  assert.match(await invoke('code_index', { action: 'build', repoRoot: whitelistRoot }), /files indexed: 2/)
  const keptHits = await invoke('code_search', { query: 'KEPT_MARKER_fn', repoRoot: whitelistRoot })
  assert.equal(keptHits[0]?.file, 'extensions/keep/kept.ts')
  assert.deepEqual(await invoke('code_search', { query: 'SKIPPED_fn', repoRoot: whitelistRoot }), [])
  const keptPack = await invoke('code_context', {
    task: 'Explain KEPT_MARKER_fn', repoRoot: whitelistRoot, outputFormat: 'pack',
  })
  assert.ok(keptPack.items.some(item => item.name === 'KEPT_MARKER_fn' && item.code?.includes('return 1')))
  const freshSource = path.join(whitelistRoot, 'extensions/keep/fresh.ts')
  writeFileSync(freshSource, 'export function FRESH_MARKER_fn() { return 91 }\n')
  assert.equal((await invoke('code_search', { query: 'FRESH_MARKER_fn', repoRoot: whitelistRoot }))[0]?.name, 'FRESH_MARKER_fn')
  rmSync(freshSource)
  assert.deepEqual(await invoke('code_search', { query: 'FRESH_MARKER_fn', repoRoot: whitelistRoot }), [])

  // ArkTS must work from the actual installed package, without native grammar
  // bindings or the source checkout. Keep the fixture tiny and mixed ETS/TS.
  const arkRoot = path.join(smokeDir, 'arkts-repo')
  mkdirSync(path.join(arkRoot, '.git'), { recursive: true })
  writeFileSync(path.join(arkRoot, 'logic.ts'), 'export function label() { return "package ArkTS" }\n')
  const card = '@ComponentV2\nexport struct PackageCard {\n  @Local count: number = 0;\n  build() { Column() { Text(label()) } }\n}\n'
  writeFileSync(path.join(arkRoot, 'Card.ets'), "import { label } from './logic'\n" + card)
  const arkIndex = await plugin.buildIndex(arkRoot)
  assert.equal(arkIndex.files.length, 2)
  assert.ok(arkIndex.files.every(file => file.diagnostic.status === 'parsed'))
  assert.equal(arkIndex.files.find(file => file.path === 'Card.ets').lang, 'arkts')
  assert.equal((await invoke('code_search', { query: 'PackageCard', repoRoot: arkRoot }))[0]?.file, 'Card.ets')
  const arkPack = await invoke('code_context', { task: 'Explain PackageCard in Card.ets', repoRoot: arkRoot, outputFormat: 'pack', budgetChars: 5000 })
  assert.ok(arkPack.items.some(item => item.name === 'PackageCard' && item.code?.includes('@ComponentV2')))
  assert.ok(JSON.stringify(arkPack).length <= 5000)
  assert.ok(arkPack.items.some(item => item.name === 'label' && item.provenance === 'explicit-import-binding'))
  const arkFresh = path.join(arkRoot, 'Fresh.ets')
  writeFileSync(arkFresh, 'export function ARK_PACKAGE_ADDED() {}\n')
  assert.equal((await invoke('code_search', { query: 'ARK_PACKAGE_ADDED', repoRoot: arkRoot }))[0]?.name, 'ARK_PACKAGE_ADDED')
  writeFileSync(arkFresh, 'export function ARK_PACKAGE_EDITED() {}\n')
  assert.equal((await invoke('code_search', { query: 'ARK_PACKAGE_EDITED', repoRoot: arkRoot }))[0]?.name, 'ARK_PACKAGE_EDITED')
  rmSync(arkFresh)
  assert.deepEqual(await invoke('code_search', { query: 'ARK_PACKAGE_EDITED', repoRoot: arkRoot }), [])
  writeFileSync(path.join(arkRoot, 'Broken.ets'), '@Component\nstruct Broken { build() {')
  assert.match(await invoke('code_index', { repoRoot: arkRoot }), /index incomplete:/)

  // Issue #5: exercise actual installed Rust signatures, not source imports.
  const rustRoot = path.join(smokeDir, 'rust-repo')
  mkdirSync(path.join(rustRoot, '.git'), { recursive: true })
  writeFileSync(path.join(rustRoot, 'repro.rs'), [
    'pub struct PublicOne { pub field: u32 }',
    'struct PrivateOne { field: u32 }',
    'pub enum PublicEnum { A }',
    'enum PrivateEnum { A }',
    'pub trait PublicTrait { fn run(&self); }',
    'trait PrivateTrait { fn run(&self); }',
    'pub fn public_function(a: u32) -> u32 { a }',
    'fn private_function(a: u32) -> u32 { a }',
    'pub(crate) struct CrateOnly;',
    'pub(in crate) enum Restricted { A }',
    'fn caller() { let value = PublicOne { field: public_function(1) }; }',
  ].join('\n'))

  // Issue #20 & #21: TSX grammar parses JSX cleanly without creating .dsh-code-index in the repo.
  const tsxRoot = path.join(smokeDir, 'tsx-repo')
  mkdirSync(path.join(tsxRoot, '.git'), { recursive: true })
  mkdirSync(path.join(tsxRoot, 'app'), { recursive: true })
  writeFileSync(
    path.join(tsxRoot, 'app/account-workspace.tsx'),
    'export function AccountWorkspace({ title }: { title: string }) { return <section><h1>{title}</h1></section> }\n',
  )
  const tsxStatus = await invoke('code_index', { action: 'build', repoRoot: tsxRoot })
  assert.match(tsxStatus, /languages: tsx/)
  assert.doesNotMatch(tsxStatus, /index incomplete:/)
  assert.equal((await invoke('code_search', { query: 'AccountWorkspace', repoRoot: tsxRoot }))[0]?.file, 'app/account-workspace.tsx')
  assert.equal(existsSync(path.join(tsxRoot, '.dsh-code-index')), false, 'default cache must not create .dsh-code-index inside target repos')

  // Multi-project isolation: A -> B -> A session switching, external add/delete freshness, and change context.
  const isoRepoA = path.join(smokeDir, 'iso-a')
  const isoRepoB = path.join(smokeDir, 'iso-b')
  for (const dir of [isoRepoA, isoRepoB]) mkdirSync(path.join(dir, '.git'), { recursive: true })
  mkdirSync(path.join(isoRepoA, 'src'), { recursive: true })
  mkdirSync(path.join(isoRepoB, 'src'), { recursive: true })
  writeFileSync(path.join(isoRepoA, 'src/alpha.ts'), 'export function ISO_ALPHA_ONLY() { return 101 }\n')
  writeFileSync(path.join(isoRepoB, 'src/beta.ts'), 'export function ISO_BETA_ONLY() { return 202 }\n')
  const invokeAt = (cwd, name, args) => tools.get(name).execute(args, { agent: { session: { header: { cwd } } } })
  assert.equal((await invokeAt(isoRepoA, 'code_search', { query: 'ISO_ALPHA_ONLY' }))[0]?.file, 'src/alpha.ts')
  assert.deepEqual(await invokeAt(isoRepoA, 'code_search', { query: 'ISO_BETA_ONLY' }), [])
  assert.equal((await invokeAt(isoRepoB, 'code_search', { query: 'ISO_BETA_ONLY' }))[0]?.file, 'src/beta.ts')
  assert.deepEqual(await invokeAt(isoRepoB, 'code_search', { query: 'ISO_ALPHA_ONLY' }), [])
  const isoFreshB = path.join(isoRepoB, 'src/fresh.ts')
  writeFileSync(isoFreshB, 'export function ISO_BETA_FRESH() { return 303 }\n')
  assert.equal((await invokeAt(isoRepoB, 'code_search', { query: 'ISO_BETA_FRESH' }))[0]?.name, 'ISO_BETA_FRESH')
  rmSync(isoFreshB)
  assert.deepEqual(await invokeAt(isoRepoB, 'code_search', { query: 'ISO_BETA_FRESH' }), [])
  const isoChangeB = await invokeAt(isoRepoB, 'code_change_context', { files: ['src/beta.ts'] })
  assert.match(isoChangeB, /ISO_BETA_ONLY/)
  assert.doesNotMatch(isoChangeB, /ISO_ALPHA_ONLY/)
  const isoContextA = await invokeAt(isoRepoA, 'code_context', { task: 'Explain ISO_ALPHA_ONLY' })
  assert.match(isoContextA, /ISO_ALPHA_ONLY/)
  assert.doesNotMatch(isoContextA, /ISO_BETA_ONLY/)
  assert.deepEqual(await invokeAt(isoRepoA, 'code_search', { query: 'ISO_BETA_ONLY' }), [])

  for (const dispose of disposers.reverse()) dispose()

  const compactRegistered = []
  const compactDisposers = []
  plugin.apply(
    {
      effect(effect) {
        const disposer = effect()
        if (typeof disposer === 'function') compactDisposers.push(disposer)
      },
      tools: {
        register(tool) {
          compactRegistered.push(tool.name)
          return () => {}
        },
      },
      systemPrompt: { section: () => () => {} },
    },
    { autoInject: false, codeHealth: true, toolSurface: 'compact' },
  )
  assert.deepEqual(compactRegistered, ['code_index', 'code_context', 'code_health'])
  for (const dispose of compactDisposers.reverse()) dispose()

  // Direct handlers above verify package behavior; this separate check runs
  // through the selected RC's real schema/dispatch/rendering pipeline.
  const { Context } = await import(pathToFileURL(consumerRequire.resolve('@deepseek-ai/cordis')).href)
  const { default: ToolRuntime } = await import(pathToFileURL(consumerRequire.resolve('@deepseek-ai/dsh-tools')).href)
  const nativeContext = new Context()
  nativeContext.provide('systemPrompt', { tools: () => () => {}, section: () => () => {} })
  const runtime = new ToolRuntime(nativeContext)
  if (isV03) {
    const { NativeToolRegistry } = await import(pathToFileURL(consumerRequire.resolve('@deepseek-ai/dsh-tools/pipeline')).href)
    runtime.setRoot(new NativeToolRegistry('smoke'))
  } else if (batchRuntime) {
    const { NativeToolExecutor } = await import(pathToFileURL(consumerRequire.resolve('@deepseek-ai/dsh-tool-executor-native')).href)
    runtime.setExecutor(new NativeToolExecutor(nativeContext))
  }
  const nativeDisposers = plugin.tools.map(tool => runtime.register(tool))
  try {
    const nativeInvoke = async (name, args) => {
      const callId = `release:${nativeCalls}:${name}`
      const result = batchRuntime
        ? (await runtime.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }], signal: new AbortController().signal })).results[0].result
        : await runtime.execute({ callId, name, arguments: args, signal: new AbortController().signal })
      assert.equal(result.isError, false, JSON.stringify(result.content))
      nativeCalls++
      return result
    }
    await nativeInvoke('code_index', { action: 'build', repoRoot: arkRoot })
    const search = await nativeInvoke('code_search', { query: 'PackageCard', repoRoot: arkRoot })
    assert.equal(search.value[0]?.file, 'Card.ets')
    assert.ok(search.meta, 'search presentation metadata must survive runtime dispatch')
    for (const outputFormat of ['text', 'pack']) {
      const result = await nativeInvoke('code_context', {
        task: 'Explain PackageCard in Card.ets', repoRoot: arkRoot, outputFormat, budgetChars: 5000,
      })
      assert.match(JSON.stringify(result.content), /@ComponentV2/)
      assert.equal(typeof result.value, outputFormat === 'pack' ? 'object' : 'string')
      if (outputFormat === 'pack') assert.ok(JSON.stringify(result.value).length <= 5000)
    }
    await nativeInvoke('code_index', { action: 'build', repoRoot: rustRoot })
    const rustSymbols = await nativeInvoke('code_symbols', { repoRoot: rustRoot })
    assert.ok(rustSymbols.value.some(symbol => symbol.name === 'CrateOnly' && symbol.signature === 'CrateOnly' && !symbol.exported))
    assert.ok(rustSymbols.value.some(symbol => symbol.name === 'Restricted' && symbol.signature === 'Restricted' && !symbol.exported))
    const rustMap = await nativeInvoke('code_map', { repoRoot: rustRoot })
    const health = await nativeInvoke('code_health', { repoRoot: rustRoot })
    assert.match(health.value, /repo health/)
    for (const name of ['PublicOne', 'PublicEnum', 'PublicTrait']) {
      const search = await nativeInvoke('code_search', { query: name, repoRoot: rustRoot })
      assert.equal(search.value[0]?.name, name)
      assert.equal(search.value[0]?.signature, name)
      assert.match(JSON.stringify(search.content), new RegExp(name))
      assert.match(rustMap.value, new RegExp(name))
      const refs = await nativeInvoke('code_refs', { symbol: name, repoRoot: rustRoot })
      assert.match(refs.value, new RegExp(`${name} — repro.rs:`))
      assert.match(refs.value, /callers \(0\)/) // no invented struct-literal/type-use edges
    }
    const rustFunction = await nativeInvoke('code_refs', { symbol: 'public_function', repoRoot: rustRoot })
    assert.match(rustFunction.value, /callers \(1\)/)
    const xrayRoot = path.join(smokeDir, 'xray-demo')
    execFileSync(process.execPath, [path.join(smokeDir, 'node_modules', packageJson.name, 'scripts/impact-xray-demo.mjs'), xrayRoot], { encoding: 'utf8' })
    const legacyChange = await nativeInvoke('code_change_context', { repoRoot: xrayRoot })
    const xray = await nativeInvoke('code_change_context', { repoRoot: xrayRoot, outputFormat: 'xray' })
    assert.equal(typeof legacyChange.value, 'string')
    assert.deepEqual(xray.content, legacyChange.content)
    assert.equal(xray.meta.card, 'impact-xray'); assert.equal(xray.meta.version, 2)
    assert.equal(xray.meta.edges.filter(e => e.kind === 'call').length, 6)
    assert.equal(xray.meta.edges.filter(e => e.kind === 'import').length, 3)
    assert.equal(xray.meta.tests.length, 1)
    assert.equal(xray.meta.evidence.scope, 'indexed-static-only')
    assert.equal(xray.meta.evidence.tests.verification, 'not-run')
    for (const budgetChars of [300, 500, 1000, 2000, 5000, 20000]) {
      const review = await nativeInvoke('code_change_context', { repoRoot: xrayRoot, outputFormat: 'review', budgetChars })
      assert.ok(JSON.stringify(review.value).length <= budgetChars)
      assert.equal(review.value.brief.verification, 'not-run')
      assert.deepEqual(review.content, [{ type: 'text', text: review.value.text }])
    }
    assert.deepEqual(new Set(xray.meta.edges.map(e => e.resolution)), new Set(['exact', 'import-scoped', 'name-only']))
    assert.ok(xray.meta.paths.some(p => p.edgeIds.length === 2 && p.resolution === 'exact' && !p.omitted))
    assert.ok(Buffer.byteLength(JSON.stringify(xray.meta)) <= plugin.XRAY_LIMITS.metadataBytes)
    for (const item of [...xray.meta.nodes, ...xray.meta.edges]) {
      const e = item.evidence
      assert.equal(typeof e.code, 'string')
      const lines = readFileSync(path.join(xrayRoot, e.file), 'utf8').split(/\r?\n/)
      assert.equal(e.code, lines.slice(e.startLine - 1, e.startLine - 1 + e.code.split('\n').length).join('\n'))
    }
    console.log('Impact X-Ray installed runtime: default text, call/import/test/path provenance and source windows passed')
    for (const outputFormat of ['text', 'pack']) {
      const result = await nativeInvoke('code_context', {
        task: 'Explain PublicOne', repoRoot: rustRoot, outputFormat, budgetChars: 5000,
      })
      assert.match(JSON.stringify(result.content), /PublicOne/)
      if (outputFormat === 'pack') assert.ok(result.value.items.some(item => item.name === 'PublicOne' && item.code?.includes('pub struct PublicOne')))
    }

    // v0.14.0 installed runtime smoke: path alias, barrel re-export, commandLead, cycle-warning, cross-package impact.
    const v14Root = path.join(smokeDir, 'v14-mono')
    for (const dir of ['packages/core/src', 'apps/web/src', 'apps/web/tests']) {
      mkdirSync(path.join(v14Root, dir), { recursive: true })
    }
    writeFileSync(path.join(v14Root, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n  - 'apps/*'\n")
    writeFileSync(path.join(v14Root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    writeFileSync(path.join(v14Root, 'package.json'), JSON.stringify({
      name: 'v14-smoke-mono',
      private: true,
      scripts: { test: 'vitest run' },
      devDependencies: { vitest: '^4.0.0' },
    }))
    writeFileSync(path.join(v14Root, 'tsconfig.json'), [
      '{',
      '  // JSONC path alias for installed smoke',
      '  "compilerOptions": {',
      '    "baseUrl": ".",',
      '    "paths": { "@core/*": ["packages/core/src/*"] }',
      '  }',
      '}',
    ].join('\n'))
    writeFileSync(path.join(v14Root, 'packages/core/package.json'), JSON.stringify({ name: '@smoke/core' }))
    writeFileSync(path.join(v14Root, 'apps/web/package.json'), JSON.stringify({ name: '@smoke/web' }))
    writeFileSync(path.join(v14Root, 'packages/core/src/a.ts'), "import { helperB } from './b'\nexport function coreApi(x: number) { return helperB(x) + 1 }\n")
    writeFileSync(path.join(v14Root, 'packages/core/src/b.ts'), "import { coreApi } from './a'\nexport function helperB(x: number) { return x > 0 ? coreApi(0) : 1 }\n")
    writeFileSync(path.join(v14Root, 'packages/core/src/index.ts'), "export { coreApi as renamedCoreApi } from './a'\n")
    writeFileSync(path.join(v14Root, 'apps/web/src/page.ts'), "import { renamedCoreApi } from '@core/index'\nexport function mountPage(x: number) { return renamedCoreApi(x) }\n")
    writeFileSync(path.join(v14Root, 'apps/web/tests/page.spec.ts'), "import { mountPage } from '../src/page'\nexport function testMount() { return mountPage(2) }\n")
    const gitV14 = (...args) => execFileSync('git', args, { cwd: v14Root, encoding: 'utf8', windowsHide: true, stdio: 'pipe' })
    gitV14('init', '-q')
    gitV14('add', '.')
    gitV14('-c', 'user.name=Smoke', '-c', 'user.email=smoke@example.invalid', 'commit', '-qm', 'base')
    writeFileSync(path.join(v14Root, 'packages/core/src/a.ts'), "import { helperB } from './b'\nexport function coreApi(x: number) { return helperB(x) + 10 }\n")

    const v14Refs = await nativeInvoke('code_refs', { symbol: 'coreApi', repoRoot: v14Root })
    assert.match(v14Refs.value, /apps\/web\/src\/page\.ts/)
    assert.match(v14Refs.value, /tsconfig-path\+reexport\(1\)/)

    const v14Review = await nativeInvoke('code_change_context', { repoRoot: v14Root, outputFormat: 'review', budgetChars: 5000 })
    assert.equal(v14Review.value.brief.status, 'bounded')
    assert.equal(v14Review.value.brief.verification, 'not-run')
    assert.ok(JSON.stringify(v14Review.value).length <= 5000)
    assert.ok(
      v14Review.value.brief.relations.some(
        r => r.kind === 'call' && r.name === 'mountPage' && r.resolution === 'exact' && r.via?.via === 'tsconfig-path+reexport(1)',
      ),
      'Review Brief must preserve exact aliased barrel caller with via provenance',
    )
    assert.ok(
      v14Review.value.brief.tests.some(
        t => t.file === 'apps/web/tests/page.spec.ts' && /^pnpm vitest run apps\/web\/tests\/page\.spec\.ts$/.test(t.commandLead ?? ''),
      ),
      'Review Brief must derive minimal Vitest commandLead without executing tests',
    )
    assert.ok(
      v14Review.value.brief.warnings.some(w => w.includes('cycle-warning:') && w.includes('packages/core/src/a.ts') && w.includes('packages/core/src/b.ts')),
      'Review Brief must surface change-scoped cycle-warning',
    )
    assert.ok(
      v14Review.value.brief.crossPackageImpact?.some(row => row.fromPackage === '@smoke/core' && row.toPackage === '@smoke/web'),
      'Review Brief must summarize cross-package impact under budgetChars: 5000',
    )
    const v14Xray = await nativeInvoke('code_change_context', { repoRoot: v14Root, outputFormat: 'xray' })
    assert.ok(
      v14Xray.meta.crossPackageImpact?.some(row => row.fromPackage === '@smoke/core' && row.toPackage === '@smoke/web'),
      'Impact X-Ray must summarize cross-package impact',
    )
    console.log('v0.14.0 installed runtime: alias, barrel re-export, commandLead, cycle-warning and cross-package impact passed')
  } finally {
    for (const dispose of nativeDisposers.reverse()) dispose()
    await nativeContext.fiber.dispose()
  }
  console.log(`release smoke passed (normal npm peer resolution and DSH runtime) for ${packageJson.name}@${packageJson.version} with dsh-tools@${toolsVersion}`)
  if (process.env.CIX_SMOKE_RECORD) writeFileSync(process.env.CIX_SMOKE_RECORD, JSON.stringify({
    node: process.version, version: installedPackage.version, toolsVersion, nativeCalls,
    tarball, sha256: createHash('sha256').update(readFileSync(tarball)).digest('hex'),
    installedRoot: path.join(smokeDir, 'node_modules', packageJson.name),
    methods: ['clean npm install --ignore-scripts; normal peer resolution', 'plugin apply/dispose', 'real ToolRuntime dispatch'],
    evidence: true, budgets: [300, 500, 5000], passed: true,
  }, null, 2) + '\n')
} finally {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
  if (process.env.CIX_SMOKE_KEEP === '1') console.log(`retained isolated smoke directory: ${smokeDir}`)
  else {
    assert.equal(path.dirname(path.resolve(smokeDir)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(smokeDir).startsWith('dsh-code-index-release-'))
    rmSync(smokeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
  if (!suppliedTarball) rmSync(tarball, { force: true })
}
