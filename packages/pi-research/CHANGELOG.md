# Changelog

## 1.0.0 (unreleased)

- `research-workflow` is rewritten as a pinned skill (T768g): default research method, domain
  expansion, local-first lookup, evidence and review before delivery, with details in
  `references/`. Frontmatter adds `metadata.pin: true` and `metadata.domain: research-planning`;
  `alwaysWith` stays only until the Drone cutover (T768e).

Breaking: the package is now a pure Pi extension (T736).

- Removed the Drone plugin manifest, the Desktop runtime (`dist/desktop-runtime.mjs`), the UI
  package (`ui/`: research home, citations, research runs and connector sections) and the Plugin API
  dependency.
- The `./host` export is gone; its library API moved to the package root (`"."` → `dist/lib.mjs`),
  without `createDesktopFailureCandidateSink`.
- Two `pi.extensions` entries: `dist/index.readonly.mjs` registers the seven read-only tools and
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
