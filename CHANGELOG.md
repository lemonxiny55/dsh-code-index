# Changelog

All notable changes to dsh-code-index are documented here.

## Unreleased

- Verify cached source against the working tree before reusing index rows or showing current-source excerpts. The derived index schema changes from v5 to v6; older caches are rebuilt.
- Preserve distinct call sites, resolve explicit JS/TS exports and shadowing more precisely, and reuse derived reference data for unchanged host-owned snapshots.
- Keep live tool and prompt registration in sync with settings, share map ranking across concurrent lookups, and release parsing resources only after pending work has settled.

## 0.14.3 — Dedicated TSX Grammar, Centralized DSH Data Cache & DSH 0.3.x Compatibility

- **Fix (#20 — TSX parsing):** Register first-class `tsx` language mapped to bundled `tree-sitter-tsx.wasm` (reusing TypeScript symbol/import/call queries and `CALLABLE_NODES`) so React/Next.js `.tsx` files parse cleanly with 0 errors instead of degrading to `partial` under the non-JSX TypeScript grammar. Add `cached.lang === lang` invalidation in `buildIndex` so previously cached `.tsx` entries automatically re-parse without deleting caches.
- **Feat (#21 — Centralized `~/.dsh/data/code-index` cache & session registry):** Move default index storage out of target Git repositories into `~/.dsh/data/code-index/indexes/<hash>.json` (resolving via DSH's `dshHomePath('data', 'code-index')` when mounted, falling back to `$DSH_HOME/data/code-index` then `~/.dsh/data/code-index`) alongside `registry.json` tracking canonical roots, Git worktree metadata (`gitCommonDir`, `isWorktree`), and associated DSH session IDs (plus `pruneCacheRegistry` for stale cleanup). Perform a one-time non-destructive read migration from legacy `<repo>/.dsh-code-index/` caches while writing exclusively to the central store; expose `storageMode` (`"dsh-data" | "repo"`) and `cacheDir` config options and surface resolved cache path & linked sessions in `code_index`.
- **Compat (DSH `0.3.x`):** Broaden `@deepseek-ai/dsh-tools` `peerDependencies` to cover `0.3.0-0`–`0.3.2-x` (`<0.4.0`), adapt `scripts/release-smoke.mjs` to DSH `0.3.0-rc.2` (`NativeToolRegistry` + `@deepseek-ai/dsh-home-paths`), and isolate Vitest `DSH_HOME` per test file.
- **Verified (DSH Desktop `0.3.0-rc.2`):** Passed `tsc --noEmit`, 39 Vitest suites (`389/389`), ESM/DTS/client builds, clean tarball smoke against both `0.2.1-rc.3` and `0.3.0-rc.2`, and live real-Agent session on **DSH Desktop `0.3.0-rc.2`** (`DeepSeek-V4.1-Flash High`): `.tsx` files parsed with 0 ERROR/0 MISSING (including `src/client/impact-xray.tsx` and `src/client/index.tsx`), target Git repos stayed completely free of `.dsh-code-index/`, and `~/.dsh/data/code-index/registry.json` linked the live session ID.

## 0.14.2 — Compact Tool Schemas, Slim Review Brief & `oh_modules` Exclusion

- **Fix (`src/scan.ts`):** Add `oh_modules` to `DEFAULT_EXCLUDED_DIRS` so HarmonyOS repositories without a `.gitignore` skip third-party packages cleanly, backed by a dedicated no-`.gitignore` HarmonyOS regression test.
- **Fix (`Review Brief` gaps):** Eliminate duplicate `*-in-analysis` gap tokens and shorten the verbose entry-path omission token to `entry-paths-omitted`.
- **Perf (Tool Schemas):** Slim the default 7-tool runtime JSON schema by 30.6% (6,796 B → 4,716 B; pure description prose -47.9%, 4,366 B → 2,276 B), fix description drift across `code_index`, `code_symbols`, and `code_refs`, and tighten tool routing cues to prevent `sym:v1` ID guesses, redundant `code_map` calls, and unrequested `xray` calls.
- **Perf (`Review Brief` Rendering):** Compact the `Review Brief` header, 12-char short SHA, timestamp, scope/index, and `Impact(d1)` lines (0-item skeleton `text` -59.3%, 874 → 356 chars; `{text, brief}` envelope -33.5%, 1,630 → 1,084 chars), ensuring all five `v0.14.0` fields (including `commandLead` and `crossPackageImpact`) stay intact under `budgetChars: 5000`.
- **Verified (DSH Desktop `0.2.3-alpha.2`):** Real-session live acceptance on `DeepSeek-V4.1-Flash High` confirmed 0 redundant `code_map`/`xray` calls, 0 `sym:v1` misuses, and 0 console errors on the rendered `Impact X-Ray` Desktop card.

## 0.14.1 — DSH 0.2.x & 0.2.3-alpha.2 Compatibility

- **Broaden DSH `0.2.x` & Cordis `4.x` Peer Ranges:** Expand `@deepseek-ai/dsh-tools` `peerDependencies` to `>=0.2.0-rc.2 <0.3.0 || >=0.2.1-0 <0.3.0 || >=0.2.2-0 <0.3.0 || >=0.2.3-0 <0.3.0 || >=0.2.4-0 <0.3.0 || >=0.2.5-0 <0.3.0` and optional `@deepseek-ai/cordis` `peerDependencies` to `>=4.0.1 <5.0.0 || >=4.0.5-0 <5.0.0 || >=4.1.0-0 <5.0.0 || >=4.2.0-0 <5.0.0 || >=4.3.0-0 <5.0.0 || >=4.4.0-0 <5.0.0 || >=4.5.0-0 <5.0.0`, enabling normal npm/pnpm peer resolution with DSH `0.2.3-alpha.2` (`@deepseek-ai/cordis@4.2.0-alpha.1`) without `--force` or `--legacy-peer-deps` while keeping `<0.3.0` / `<5.0.0` upper bounds.
- **Scope & Compatibility Distinction:** No indexing, call-graph, Review Brief, or cache schema v5 behavior changed from `0.14.0`. Declared `0.2.x` peer compatibility is separated from exact runtime-verified host versions (`0.2.1-rc.3` and `0.2.3-alpha.2` SDK/runtime checks; unverified future `0.2.4`/`0.2.5` releases are permitted to resolve, not pre-certified).

## 0.14.0 — Real-Repo Precision & Verification Leads

- **Path Alias & Local Package Resolution:** Lightly parse repository-local `tsconfig.json` / `jsconfig.json` (JSONC comments and trailing commas, `extends`, `baseUrl`, `paths`), local relative `package.json#exports`, and HarmonyOS `oh-package.json5` local relative dependencies (`Index.ets` default entry), skipping `node_modules` / `oh_modules` and `@ohos.*` / `@kit.*` SDK namespaces. Multi-target wildcard aliases never guess: they downgrade strictly to `import-scoped` and emit `ambiguous-alias` in `gaps`.
- **Bounded Barrel Re-export Traversal:** Traverse `export { ... } from` and `export * from` chains across `code_refs`, `code_change_context`, and `Review Brief` with `maxReexportDepth = 3` and cycle-safe `visited` guards. Named chains with a single target retain `exact` + deterministic `via` notes (e.g. `tsconfig-path+reexport(2)`); `export *` stays `import-scoped`.
- **Verification Command Leads (`commandLead`):** Derive deterministic minimal-scope verification commands in `Review Brief` `Test Leads` from `package.json` (Vitest / Jest), `pyproject.toml` (pytest), `go.mod` / `go.work` (`go test`), and `Cargo.toml` (`cargo test`). Candidate tests are never executed (`verification: "not-run"`); unrecognized or conflicting runners remain omitted and report `verification-command-unavailable`.
- **Change-Scoped Cycle Warnings (`cycle-warning`):** Reuse Tarjan SCC (`findCycles`) over the alias-aware module graph in `code_change_context(outputFormat: "review")`, surfacing bounded `cycle-warning` entries strictly for cycles touching changed files while suppressing unrelated repo cycles.
- **Monorepo Cross-Package Impact:** Parse `pnpm-workspace.yaml`, `package.json#workspaces`, `Cargo.toml`, `go.work`, and HarmonyOS `build-profile.json5` into `dirPrefix -> packageName` boundaries; summarize `Cross-package impact` in `Review Brief` and `Impact X-Ray` (client validation updated).
- **Cache Schema v5 & Hard Budget Priority:** Bump `REPO_INDEX_SCHEMA_VERSION` to `5` to rebuild legacy caches automatically (still persisting zero source text), track resolution/workspace config mtimes for incremental invalidation and chokidar live refresh, and trim optional `commandLead` / secondary summaries first under tight `300–20000` JS-char budgets without slicing source lines. Retain existing DSH peer dependency ranges.

## 0.13.0 — Review-Ready Context

- Expose exact symbol IDs in model-facing `code_symbols` results; clarify static caller direction, candidate-test and character-budget boundaries in the tool contract.
- Add opt-in `code_change_context(outputFormat: "review")`, returning a versioned Review Brief with source excerpts, static callers/import dependents, candidate tests, repository observations and explicit evidence omissions.
- Bound the complete `{text, brief}` JSON envelope to 5000 characters by default (300–20000). Reserve a relation and candidate test before filling source excerpts; preserve whole source lines and baseline-side deletion evidence.
- Keep default text, X-Ray and original Context Pack behavior. Tests remain not-run; HEAD/dirty metadata is a non-atomic observation, not a safe AgentTeam handoff token. No automatic AgentTeam integration is included.

## 0.12.0 — Reliable Context & Evidence

- Fix normal npm prerelease peer resolution for the verified DSH 0.2.1 and 0.2.2 RC groups; installation no longer needs --force. Keep the existing stable-version range and DSH runtime behavior.
- Complete bounded real-Agent rechecks for change impact/candidate tests and zero static callers; retain earlier token, Host permission and transport failures in the evidence history.
- Prepare local version metadata, bilingual Release Notes and PR text. Publication still requires final approval.

- Improve deterministic Chinese task routing, distinguish path components from explicit identifiers, and prioritize task-relevant implementation source without increasing default budgets or graph limits.
- Add optional bounded Evidence Summary to Context Packs and change context, with minimal X-Ray metadata reuse. Preserve exact / import-scoped / name-only and clearly label candidate tests, unknown targets and indexed-static scope.
- Allow optional evidence to shrink or be omitted under the existing text/JSON cap; absence is not proof that no evidence gaps exist. Keep tool names, parameters and canonical string output compatible.
- Fix English intent words inside source paths triggering unrelated change/test analysis; retain actual English change requests and explicit test-path routing.
- Establish six historical quality regressions and record package, runtime and Agent gates separately. This entry prepares a local RC only; no publication or successful real-Agent acceptance is implied. See `docs/development/v0.12.0/INTEGRATION.zh-CN.md`.

## 0.11.2 — DSH compatibility range

- Allow DSH versions from `0.2.0-rc.2` onward, including prereleases, without claiming future versions have been verified.

## 0.11.1 — DSH rc.3 compatibility

- Add the verified exact `@deepseek-ai/dsh-tools@0.2.1-rc.3` host group; retain `0.2.0-rc.2` and `0.2.1-rc.2` support without exemptions or an open-ended range.
- Verify all eight tools and Impact X-Ray in a real DSH rc.3 Web/Host environment. Keep server/client behavior, runtime dependencies and the development API baseline unchanged.
- Make rc.3 the default installed-package smoke target and include `code_health` in native runtime dispatch coverage. See `docs/archive/RELEASE_EVIDENCE_v0.11.1.md` for methods and limits.

## 0.11.0 — Impact X-Ray

- Present the existing `code_change_context` analysis in an interactive bilingual Desktop view with source-backed nodes and relationships; keep default text output and `code_context` Context Packs compatible.
- Highlight the change center, bounded relation counts and name-only / unmapped uncertainty. Preserve `exact`, `import-scoped` and `name-only` semantics and do not infer missing call edges.
- Add bounded graph projection, actual source inspection, native preview and saved-result replay without a graph framework or runtime dependencies.
- Record measured six-file and real Express observations, with underlying index-memory, static-analysis and snapshot limits in the release evidence. Desktop 0.2.1-rc.2 UI is verified; 0.2.0-rc.2 is verified for installation and ToolRuntime only.

## 0.11.0-dev.0 — Impact X-Ray (development preview, unpublished)

- Add opt-in `code_change_context` `outputFormat: "xray"`: project existing analysis into a bounded, persisted evidence card. Preserve default canonical text, Context Packs and all provenance semantics.
- Add English / 简体中文 Desktop UI, expanded graph/evidence view, actual call/import arrows, candidate tests, whole-path provenance, depth/confidence filters, selection history, local expansion and native current-file preview.
- Expose unmapped line ranges, source gaps, analysis versus presentation clipping and saved-snapshot caveats. Keep PoC v1 replay readable; validate untrusted metadata and render source as text.
- Cap graph/metadata/source size without new runtime dependencies. Add real Git fixtures, installed ToolRuntime coverage, measured observations and genuine Desktop demo material. See `docs/archive/IMPACT_XRAY_MVP.md` for verification methods and remaining limits. No release or RC approval is implied.

## 0.10.2 — Rust declaration signatures

- **fix(rust):** render struct/enum/trait signatures from their declared `name` field, rather than a leading visibility node. Correct `pub`, restricted visibility and ordinary declarations across symbol search, repo maps, context and reference definition labels. Names and stable IDs were already correct; no new reference edges are inferred.
- **fix(cache):** advance cache generation to 4 and reject old extraction on both disk and direct incremental-build paths, rebuilding unchanged source once.
- Preserve normalized `exported` semantics, tool contracts, the two exact supported DSH host groups, all nine languages and ArkTS resources. Add Rust regression and installed-runtime smoke coverage. See `docs/archive/RELEASE_EVIDENCE_v0.10.2.md` and bilingual `docs/archive/RELEASE_NOTES_v0.10.2.md`.

## 0.10.1 — DSH Desktop compatibility fix (2026-10-18)

- **fix(compat):** enumerate DSH/dsh-tools `0.2.0-rc.2 || 0.2.1-rc.2` so Desktop `0.2.1-rc.2` can activate the plugin without a version exemption. Keep the old development API baseline; no new feature or parser/resource change.
- **chore(release):** allow installation smoke to select either supported RC group against one archive; document installation and bilingual compatibility evidence. Published as npm `latest` with tag `v0.10.1`; post-merge main Node 22/24 CI and exact registry-archive verification passed. See `docs/archive/RELEASE_EVIDENCE_v0.10.1.md`.

## 0.10.0 — ArkTS & Reliable Code Context (2026-10-13)

- Add dedicated `.ets` parsing using pinned harmony-contrib/tree-sitter-arkts
  0.3.0 / ABI-14 WASM bundled with MIT notices; no native grammar installation.
- Extract component structs, methods, fields, decorators and TS-style business
  declarations with stable qualified IDs and decorator-inclusive source ranges.
  Integrate mixed ETS/TS imports, tools, Git changes and Context Packs.
- Avoid UI built-in/attribute false relationships: UI calls need local or explicit
  bindings; decorators/leading-dot modifiers are metadata. Keep default imports
  import-scoped and ambiguous ETS/TS stems unresolved. No state/rerender graph.
- Record lightweight parsed/partial/failed diagnostics and bounded issue locations;
  omit unreliable ArkTS declarations, report index gaps, and rebuild schema-2 caches.
- Add 15 ArkTS regression tests and pinned official sources (seven Browser files,
  all 15 `@Local` documentation snippets). Node 22.23.3 and 24.19.0 each pass
  235 tests, typecheck, server/client builds and real package-consumer smoke.
  See `docs/archive/RELEASE_EVIDENCE_v0.10.0.md` for actual methods and Desktop results.
- Published as npm `latest` with tag `v0.10.0` and a bilingual
  [GitHub Release](https://github.com/lemonxiny55/dsh-code-index/releases/tag/v0.10.0).
  The registry archive matches the verified stable candidate byte-for-byte;
  post-merge Node 22/24 CI passed. Publication details are in Release Evidence.

## 0.9.1 — Gitignore directory whitelist fix (2026-10-10)

- Fix Gitignore directory whitelist rules (`!dir/`) silently excluding source trees: directory probes now retain their trailing slash in both the scanner and watcher. Thanks to @bbskye5008 for the detailed report and reproduction in [Issue #2](https://github.com/lemonxiny55/dsh-code-index/issues/2).
- Apply nested `.gitignore` precedence consistently, while preserving Git's rule that files inside an ignored parent directory cannot be re-included. Add regressions for source/context retrieval, affected tests, and external add/change/delete freshness.
- Verified on Node 22/24 and with a real DSH Desktop Agent using the packaged candidate. See `docs/archive/RELEASE_EVIDENCE_v0.9.1.md` for methods, results and publication status.

## 0.9.0 — Edit-ready Context Packs (2026-10-05)

- `code_context` now includes bounded, whole-line source excerpts for primary declarations, strong callers/callees, imports, likely tests and changes. Overlapping current/base ranges are deduplicated independently. Large declarations degrade to changed-line windows, then signature-only metadata.
- One final ContextPack DTO selects candidates before presentation; both text and serialized pack respect the normalized hard character budget. Default canonical output stays a string; explicit `outputFormat: pack` enables structured output.
- Inclusion reasons remain separate from exact/import-scoped/name-only relationship provenance. Missing or stale evidence is reported rather than fabricated.
- Git symbol classification now distinguishes added/modified/deleted against a frozen commit baseline, including the betaCaller addition regression. Ambiguous identity is unclassified; reliable file renames are retained, and symbol renames are not inferred.
- Deterministic camel/snake, filename/path/signature terms, bounded graph neighborhoods, and clean-tree test seeds improve task selection. No BM25 or architecture rewrite.
- Added executable context-quality contracts for task recall, source evidence, noise exclusion, budget, isolation, worktrees, freshness, overlap and classification.
- Development target moves to matching DSH/dsh-tools `0.2.0-rc.2`. Full/compact surfaces, v0.8 configuration, Node 22/24, local-first behavior, and text calls remain supported. Public declaration files are now included in the package.
- Synced English/Chinese product docs and added a reproducible 30-second recording of real local tool calls. Web Context Card is deferred; Card replay/navigation remain unverified. No Card screenshot or benchmark claim is made.
- Final DSH Desktop `0.2.0-rc.2` real Agent verification passed: default text and explicit pack calls, bounded source/reasons/provenance, related tests, change classification and external freshness. The npm package was published manually on 2026-10-05.

See `docs/archive/RELEASE_EVIDENCE_v0.9.0.md` for verified checks and release boundaries.

## 0.8.0 — 2026-09-23

### Added
- Project-aware `RepoContextManager` keyed by canonical worktree root, with bounded inactive-context eviction and per-project index/cache isolation.
- External filesystem observation for active projects, debounced event batching, and dirty-file incremental reparsing for add/change/delete/rename events.
- Per-session dynamic repo-map selection through DSH system-prompt assembly context.
- Chinese and English dictionaries for the Web settings card.

### Improved
- `code_context`, `code_change_context`, and existing tools resolve the current session cwd and perform a freshness scan before returning context.
- Repo roots are canonicalized through the filesystem; Git worktrees keep separate roots and change state.
- Plugin disposal closes watchers, timers, settings observers, and in-flight context ownership.
- Development API target is `@deepseek-ai/dsh-tools@0.1.7-alpha.2`; package smoke retains the existing full tool surface by default.

### Release verification
- Real DSH Web verification passed: separate repo-A/repo-B contexts, A→B→A isolation, external add/delete freshness without manual rebuild, `code_change_context`, and call-relationship results; no cross-project contamination was observed.
- Settings-card Chinese and English localization is adapted to the current DSH UI. Thanks to @garyschulte for the related localization contribution in [PR #1](https://github.com/lemonxiny55/dsh-code-index/pull/1).

### Compatibility
- Existing v0.7 tools remain available; `toolSurface: full` remains the default.
- `excludeDirs` continues to mean directory names matched as exact path components; glob patterns are not accepted.
- No embeddings, remote services, or API keys are used.

## 0.7.0 — 2026-09-19

- **feat(context):** add deterministic task-aware `code_context` routing for change, symbol, architecture, test, exploration, and ambiguous tasks.
- **feat(context):** unify existing search, repo-map, call/import graph, change-aware context, affected tests, provenance, and structural signals behind one ranked context package.
- **feat(context):** add hard character budgeting, deterministic ordering, candidate deduplication, and low-priority trimming.
- **feat(surface):** add optional `toolSurface: compact` experiment while keeping the full v0.6 tool surface as the default.
- **bench:** add the v0.7 treatment arm to the context-economy benchmark without inventing model or token results.
- **compatibility:** retain all v0.6 tools and their existing argument/output behavior.

## 0.6.1 — 2026-09-18

- **fix(change-context):** map pure renames to both current and baseline symbols instead of returning only a warning.
- **fix(git):** include non-ignored untracked source files in working-tree change context while retaining bounded synthetic hunks.
- **chore(compat):** keep the conservative `@deepseek-ai/dsh-tools` peer range and verify the rc.8 registration surface with a packaged smoke test.
- **ci:** verify Node 22 and Node 24, including a clean install and plugin/tool boot from the packed tarball.
- **docs:** document the release smoke command and the measured-vs-unmeasured benchmark policy.

## 0.6.0 — 2026-09-18

- **feat(change-context):** add `code_change_context` for changed symbols, direct callers, import dependents, bounded transitive impact, entry paths, and likely affected tests.
- **feat(ids):** add stable file-qualified symbol IDs with lexical scope and duplicate-name ordinals.
- **feat(refs):** label graph provenance as `exact`, `import-scoped`, or `name-only` so weak matches are explicit.
- **feat(git):** map working-tree, staged, added, deleted, renamed, and explicit unified diffs onto indexed symbols with baseline reads for deletions.
- **bench:** add reproducible stock vs 0.5 vs local 0.6 benchmark infrastructure with honest null token accounting and completion-rate gates.

## 0.5.0 — 2026-09-13

- **feat(refs):** new `code_refs` tool — a function-level call graph built from the cache. For any symbol it returns in-repo definitions, callers (every call site invoking it, with the enclosing function) and callees (what the definition itself calls, resolved to `file:line`). Name-based resolution, so like-named symbols surface as candidate definitions rather than being guessed apart.
- **feat(extract):** call-site extraction across all eight languages (TS/JS calls + `new`, Python `call`/`attribute`, Go `call_expression`/`selector_expression`, Rust calls + `field_expression`/`scoped_identifier`, Java `method_invocation`/`object_creation_expression`, C/C++ calls + `field_expression`/`qualified_identifier`). Each call records its enclosing function (`''` at module scope), which is what makes callers/callees precise without a second parse.
- **feat(health):** optional `code_health` tool (off by default; enable with `codeHealth: true`) — Tarjan SCC detection over the import graph reports circular dependencies, and orphan-module detection flags symbol-bearing files that neither import nor are imported, excluding entry points and tests.
- **feat(search):** call fan-in is now a tie-break in `code_search` ranking — when relevance and export status are equal, a symbol called from more places ranks first.
- **feat(ui):** `code_search` and `code_symbols` emit a search-shaped `presentationMeta` and a `search` result card, so capable clients render matches as grouped-by-file results instead of raw text.
- **feat(client):** browser half — per-tool cards for the `code_*` tools (structured search results with clickable file:line) and a `code-index` settings card in the Plugins settings page (auto-inject / code_health toggles plus repo-map size), backed by a Host settings namespace registered when a settings provider is present.
- **feat(store):** caches written before call-graph support are treated as stale (calls are compared during the equality check) instead of silently shadowing the richer fresh index.
- **test:** call-extraction coverage across all eight languages, call-graph resolution, cycle/orphan detection, and end-to-end `code_refs`/`code_health` execution.

## 0.4.0 — 2026-09-08

- **feat(extract):** C and C++ support — 11 new extensions (`.cpp .cc .cxx .c++ .hpp .hxx .hh .h .ipp .tpp .inl .c`) parse through `tree-sitter-cpp`/`tree-sitter-c` with zero new dependencies (both grammars ship in the existing `tree-sitter-wasms` pack). Symbol extraction resolves names through the declarator chain: free functions, in-class methods, out-of-class definitions (`Scene::queryRegion` → bare `queryRegion`), constructors, templates, namespaces (→ module kind), structs/unions, enums and typedefs. `public:`/`private:` section tracking (structs default public, classes private) plus `static` internal-linkage detection drive the exported flag.
- **feat(map):** `#include "…"` specifiers feed the import graph — quoted includes resolve in-repo (sibling-relative and project-root styles), `<system>` headers are dropped, and bare-path candidates match extension-carrying targets (`net/socket.hpp`).
- **feat(extract):** signatures hard-capped at 80 chars so multi-line C++ declarations (mock frameworks, template specials) cannot blow up repo-map rows or search hits.
- **fix(map):** symbol dedupe on `kind|name|line` guards double captures (e.g. a typedef aliasing a struct definition).

## 0.3.1 — 2026-09-04

- **feat(extract):** adapt to web-tree-sitter ≥ 0.25 — ESM named exports (`Language`, `Query`, `Node`) replace the 0.20.x CJS default export, the deprecated `lang.query()` gives way to the `Query` constructor, a null `parse()` result now raises instead of failing downstream, and node-child access hardens with optional chaining.
- **fix(pkg):** declare `@deepseek-ai/dsh-tools` as an optional peer dependency instead of a bundled runtime dependency (it moves to devDependencies for local typechecking), and ship the `scripts/` directory in the published package.
- **docs:** refresh the positioning copy in both READMEs and update the web-tree-sitter version note to `^0.25`.

## 0.3.0 — 2026-09-03

- **feat(map):** personalized PageRank over the import graph replaces flat in-degree counting — rank flows A→B when A imports B, so a hub that other hubs themselves import now outranks a merely popular leaf (the transitive signal +0.5-per-importer could not see). The teleport vector is each file's density share, keeping graph-less repos at their exact 0.2.x ordering; deterministic power iteration (d=0.85).
- **docs:** add a Feedback section to both READMEs — usage reports and ranking misbehaves now have an explicit entry point.

## 0.2.0 — 2026-08-28

- **feat(extract):** Go, Rust and Java support — functions/methods/types map onto the existing kind model (Go structs → class, interfaces → interface, uppercase = exported; Rust impl fns → method, `pub` = exported; Java records/interface members handled), and their imports feed reference ranking (`import` paths, `use` declarations, Java package imports).
- **feat(map):** reference-aware ranking — imports are extracted per file (ES imports/re-exports, Python imports) and each in-repo import adds 0.5 to the target's map score, so heavily-imported core files outrank symbol-dense-but-peripheral ones. Resolution handles extensions, index files, `__init__.py`, and Go/Java-style rooted paths via suffix fallback.
- **feat(search):** subsequence fuzzy matching (score 0.3, 3+ char queries) — 'cfgldr' now finds `configLoader` below exact/prefix/substring hits.
- **feat(extract):** correct Python semantics — class-body `def`s are now `method` (was `function`), and top-level defs/classes are `exported: true` since Python module-level symbols are importable; `exportedOnly` filtering now works for Python.
- **feat(config):** new `mapTtlMs` option for the auto-injected map's refresh interval (default 60 000 ms, floor 1 000 ms).
- **feat(map):** downweight test-looking paths in repo-map ranking (0.2× multiplier for `tests/`, `__tests__/`, `*.spec.*`, `*.test.*`, `test_*.py`, `*_test.py/go`) — symbol density actively favoured test files, so maps led with them.
- **fix(extract):** collapse multi-line parameter lists in signatures to one line; they wrapped the repo-map format and burned its char budget.
- **fix(extract):** index only module-level variables. The `variable_declarator` query matches at any depth, so function-body locals leaked in as noise — on one mid-size repo, 36% of all indexed symbols were locals.
- **fix(extract):** `exported` no longer leaks through class bodies: methods inside an `export class` (including `private` ones) were marked `exported: true` because the ancestor walk reached the enclosing `export_statement`. Only module-level declarations count now.
- **fix(store):** self-heal empty `symbol.file` fields from legacy caches on load, so the "file is always set" invariant holds at the persistence boundary.
- **feat:** index Python sources (functions + classes) alongside TS/JS.
- **chore(pkg):** add Node engines, repository/homepage metadata, npm + CI badges.
- **ci:** GitHub Actions workflow (typecheck + test + build) on push/PR.
- **test:** end-to-end tool-execute coverage (fixture repo → session cwd → query) and cache self-heal tests.

## 0.1.0 — 2026-08-21

- Initial release.
- Tools: `code_index`, `code_symbols`, `code_search`, `code_map`.
- Tree-sitter symbol index for TypeScript + JavaScript (WASM, no native build).
- Incremental mtime cache under `<repo>/.dsh-code-index/`.
- Optional bounded system-prompt repo-map injection (60s TTL, `autoInject` toggle).
- Config: `excludeDirs`, `mapTopFiles`, `mapMaxChars`.
