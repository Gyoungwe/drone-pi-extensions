# Changelog

## 1.2.5 (2026-12-29)

- Added optional host credential lookup (`host-credentials.ts`) for OpenAlex, NCBI, and Semantic Scholar with zero-leak credential redaction (`credential-redaction.ts`) and cross-origin redirect credential stripping in `public-http.ts` (Item #694 P0-B, #228).
- Bundled tightened `node-runtime/scrub-secrets` `Basic`/`Bearer` rules synced from Drone (Item #656, #224).

## 1.2.4 (2026-12-27)

- Bundled synced `node-runtime/scrub-secrets` rules covering single- and double-quoted `Bearer` and `Authorization` header values (Item #656).

## 1.1.5 (2026-12-08)

- Hardened visual PDF CLI render fallback and contract validation, pruned dead evidence helpers, and consolidated `node-runtime` helpers in source-archive and research-loop modules (T891, #158, #159).

## 1.1.4 (2026-12-08)

- Added visual PDF page reader (`read_pdf_pages`) with host/CLI render fallback, improved PDF layout text slicing, and adapted research-loop breaker quota handling for zero-cost local models while keeping `UNKNOWN_QUOTA` fail-closed when `maxCost` is configured (T887, #156).

## 1.1.3

- Upgraded `pdfjs-dist` from `6.3.289` to `6.5.438` to align with Drone Wave U1 (#249).

## 1.1.2

- Slimmed build artifacts with shared esbuild/digest helpers and hardened IP/SSRF and run-UI symlink escape guards (T841, #150).

## 1.0.1 (unreleased)

- Switched all tools to `exposure: "deferred"` with capability-domain namespaces (T768e / T774): local research, connector, web and literature tools use `domain.literature-web`; Zotero tools (`research_zotero_*`) use `domain.knowledge-base`. Plain Pi users enable `+tool_search` or pair with `drone-harness`.
- Removed transitional `alwaysWith` frontmatter from `skills/research-workflow/SKILL.md`.

## 1.0.0 (unreleased)

- `research-workflow` is rewritten as a pinned skill (T768g): default research method, domain
  expansion, local-first lookup, evidence and review before delivery, with details in
  `references/`. Frontmatter adds `metadata.pin: true` and `metadata.domain: research-planning`;
  `alwaysWith` stays only until the Drone cutover (T768e).

Breaking: the package is now a pure Pi extension (T736).

- New read-only tools `web_search` and `fetch_content` (T768f), `exposure: "deferred"` under
  `namespace: domain.literature-web`. `web_search` asks the search model
  (`pi-research.searchModel` / `PI_RESEARCH_SEARCH_MODEL`, default `deepseek/deepseek-flash`) to
  search with DeepSeek's built-in web search; `fetch_content` is Drone's `webfetch` with its SSRF
  guard. `literature_search` (T769c) searches OpenAlex, Crossref and PubMed without keys and
  returns one search receipt per provider.

- Removed the Drone plugin manifest, the Desktop runtime (`dist/desktop-runtime.mjs`), the UI
  package (`ui/`: research home, citations, research runs and connector sections) and the Plugin API
  dependency.
- The `./host` export is gone; its library API moved to the package root (`"."` → `dist/lib.mjs`),
  without `createDesktopFailureCandidateSink`.
- Two `pi.extensions` entries: `dist/index.readonly.mjs` registers the read-only tools and
  answers `pi-research:read`; `dist/index.mjs` registers only the four tools that write and the
  research-run hooks. The deposit tool finds reads in the session branch.
- `research_zotero_status`, `research_zotero_save` and `research_zotero_update` now work in plain Pi.
  Each write asks once with `ctx.ui.confirm`; keys come from `pi-research:credential`, then
  `ZOTERO_*` variables, then `pi-research.zotero` settings.
- Configuration moved to Pi settings (`pi-research.sourceDir`, `contactEmail`, `replyLanguage`) with
  `PI_RESEARCH_*` overrides. `DRONE_RESEARCH_SOURCE_DIR`, `DRONE_CONTACT_EMAIL` and
  `DRONE_REPLY_LANGUAGE` are read until 2.0.0.
- The host event `drone:context-evicted` is now `pi-research:host.context-evicted` with `v: 1`.
- Tools declare `annotations`, `namespace` and `exposure: "direct"` instead of `drone: {…}`; every
  `details` carries `v: 1`. `research_read_source` details add `source_root` and `file`.
- pdf.js is no longer copied into the entries; it loads from the `pdfjs-dist` dependency.
