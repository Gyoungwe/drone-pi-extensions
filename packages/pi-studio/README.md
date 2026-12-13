# `@gyoungwe/pi-studio`

Pure Pi 1.8.0 extension package for search-before-build capability discovery, fail-closed skill/script import, and deterministic artifact verification. Works in both standalone Pi CLI and Drone Desktop with zero host coupling.

## Tools

All tools are registered with `exposure: "deferred"` and explicit TypeBox schemas.

| Tool | Entry | Read-Only | Purpose |
| --- | --- | --- | --- |
| `studio_check` | `dist/index.readonly.mjs` | Yes | Scans local Pi skills, MCP configs, and installed packages; checks Node 22/ES2024 native replacements (built-in + optional `module-replacements` manifests); recommends minimal carrier. |
| `studio_verify` | `dist/index.readonly.mjs` | Yes | Deterministic gate for `skill`, `pi-extension`, `mcp`, and `hook` artifacts. |
| `studio_import` | `dist/index.mjs` | No | Fail-closed two-stage (`preview` -> `apply`) importer for Skills (`owner/repo@skill`, GitHub blob/tree URL, HTTPS `SKILL.md`, local dir) and workspace script wrappers (`.py`/`.R`/`.sh` -> `.pi/extensions/<name>.ts`). |

## Skills

- `skills/studio-create/SKILL.md`: Progressive-disclosure authoring guide (`<= 1800` bytes body) with on-demand references in `skills/studio-create/references/`.

## Events

- `pi-studio:verify.exec/v1` (package-private request/reply): `dist/index.readonly.mjs` emits bounded verification probe requests (`cli-lint`, `mcp-handshake`); `dist/index.mjs` subscribes and executes them. When only `dist/index.readonly.mjs` is loaded (read-only bot session), subprocess checks cleanly report `skipped` or read-only refusal without importing `node:child_process`.

## Public Library Exports (`@gyoungwe/pi-studio`)

Exports `runStudioCheck`, `runStudioImport`, `runStudioVerify`, `findNativeReplacements`, `parseSkillDocument`, `STUDIO_TOOL_NAMES`, `STUDIO_NAMESPACE`, `STUDIO_VERIFY_EXEC_TOPIC`, and TypeScript result/detail types. Also exports `agentskills.io` full-directory bundle & marketplace primitives for downstream hosts:

- **Bundle import & security scanning**: `resolveSkillBundle`, `loadLocalSkillBundle`, `scanTextSecurity`, `scanBundleSecurity`, `hasBlockingSecurityFindings`, `buildScriptsReview`, `assertSafeBundleRelativePath`, `isAllowedSkillBundlePath`, `isExecutableScriptPath`
- **Atomic install & `.drone-source.json` lockfile**: `installSkillBundleAtomic`, `buildDroneSourceLock`, `readDroneSourceLock`, `computeBundleDigest`, `DRONE_SOURCE_LOCK_FILENAME`
- **Anthropic `.claude-plugin/marketplace.json` & research skill catalog**: `parseClaudeMarketplace`, `parsePluginMcpJson`, `PRESET_RESEARCH_SKILL_SOURCES`, `marketplaceToCatalogEntries`, `parseGitHubTreeToSkillCatalog`

Does not export a default extension factory.
