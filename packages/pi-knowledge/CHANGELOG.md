# Changelog

## [1.6.3] - 2026-12-29

- Added the `pi-knowledge:local-embed/v1` host event bridge in `semantic-provider` and `runtime-host`, aligned `research-show-me` skill domain metadata to `figures-presentation`, and hardened read-only/untrusted guidance (Item #690 Stage 1B, #227).
- Bundled tightened `node-runtime/scrub-secrets` `Basic`/`Bearer` rules synced from Drone (Item #656, #224).

## [1.6.2] - 2026-12-27

- Accepted quoted `origin: "drone-auto"` / `'drone-auto'` frontmatter in `wiki-tier` while preserving K3 core-wiki adversarial guards, and bundled updated `node-runtime` BOM/boundary frontmatter parsing and quoted-Bearer `scrub-secrets` redaction (Item #656).

## [1.6.1] - 2026-12-27

- Enforced `K3` (`core-wiki-modify`) on existing non-`Inbox/`, non-`origin: drone-auto` core Wiki pages so managed-block appends cannot bypass human approval, and returned `autoApplied: false` on pending auto-apply attempts (Item #650).
- Updated `knowledge_wiki` tool schema, `path` description, and target-path guidance to explicitly list `Inbox/<slug>.md` and `Projects/<project>/Inbox/<slug>.md` alongside `Wiki/` paths (Item #650).
- Exposed `beforeHash` in `wikiHistory` summaries for update proposals (Item #650).

## [1.6.0] - 2026-12-27

- Added K1/K2/K3 Wiki proposal tiering with safe `workspace_sources` K1 pure-new auto-write (#220).
- Enforced `Inbox/` whitelist routing for auto-written Wiki entries and hardened CAS undo `CONFLICT` handling (#220).

## [1.5.0] - 2026-12-25

- Enabled zero-configuration `__local__` hybrid recall, temporal arm (`semantic_chunks.mtime`), and pre-fusion per-arm `cap_per_source` capping (#209).
- Added persisted embedding dimension fingerprint isolation and PM-417 empty-vault zero-inference short-circuit (#209).
- Added PM-474 Data-before-Index degradation semantics and blocked non-loopback plaintext HTTP semantic endpoints (#209).

## 1.4.3 (2026-12-25)

- Added fail-closed `workspace_sources` support for Wiki update proposals, enabling controlled workspace source file ingestion with strict containment, TOCTOU, Unicode/sensitive-path, and review-integrity validation (#207).
- Clarified `targetWikiPath` validation errors and flat path guidance for Wiki proposals (#207).

## 1.3.1 (2026-12-10)

- Added explicit `scopeMode` (`project-only` | `project-first` | `all`), validated `projectAliases`, and hit `scope` / `matchedScope` / `projectId` / `lexicalScore` across lexical search, semantic candidates, hydration, graph expansion, and `pi-knowledge:read` (T925e, #168).
- Added sanitized `drone-knowledge-navigation` error telemetry (`prepare_failed` | `vault_unavailable` | `timeout`) and consumed current-turn harness `drone-route-hint` / `drone-context-recall` signals while preserving standalone pure-Pi fallback.

## 1.3.0 (2026-12-09)

- Added Vault dynamic category registry (`.pi/knowledge-categories.json`) with core 10 seed categories, two-way category discovery (`frontmatter.category` → `type` → folder → filename), anti-fragmentation collision & synonym normalization, atomic merge/note rewrite guards, read-only `categories` query, `pi-knowledge:categories` write topic, and pure Pi tool `knowledge_manage_categories` (T910a, #162).

## 1.2.3 (2026-12-08)

- Hardened semantic provider security, truncation, search policy, and worker transport, pruned dead code, and consolidated `node-runtime` helpers across core modules and worker runtime (T891, #158, #159).

## 1.2.2

- Added process-local ref-counted shared SQLite worker & writer-lease coordinator across concurrent sessions/read hosts while preserving strict cross-process fail-closed lock exclusion, plus dynamic `PI_CODING_AGENT_DIR`-aware `unconfiguredHint()` (T881a-ext, #154).

## 1.2.1

- Added Mode B pure-knowledge copy-migration engine (`tidy.modeBPlan`, `tidy.modeBApply`, `tidy.modeBUndo`), unified `drone-note/1` taxonomy, Dataview/Canvas relinking, and rollback safety (#216, #151).
- Slimmed build artifacts and hardened symlink/atomic-write/digest safety (T841, #150).

## 1.0.2

- Added `pi-knowledge.enabled` / `PI_KNOWLEDGE_ENABLED` toggle and bypassed strict publication/not-prepared warnings when Vault is unconfigured/disabled or on unprimed non-Vault/custom turns (T790b).

## 1.0.1 (unreleased)

- Switched all tools (including `knowledge_cloud_sync`) to `namespace: { name: "domain.knowledge-base" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.
- Removed transitional `alwaysWith` frontmatter from `skills/research-vault/SKILL.md`.

## 1.0.0 (unreleased)

- `research-vault` is cut from 24.6 KB to a pinned core under 2 KB (T768g); setup, evidence,
  writing and delivery details move to `references/`. It drops tools and commands that no longer
  exist (`research_setup_*`, `research_deposit_knowledge`, `research_summarize_run`,
  `set_status`, `/obsidian-setup`) and adds `metadata.pin: true`, `metadata.domain: knowledge-base`.
- The per-turn knowledge loop no longer names `web_search` or `research_deposit_knowledge`: it
  points to whatever literature or web tools the session provides and to real write tools only.
- `pi-knowledge:credential`: the request and its `reply` are frozen; only one answer carrying `CREDENTIAL_BRAND` (`Symbol.for("@gyoungwe/pi-knowledge/credential@1")`, exported by the library with the answer type `CredentialReply`) is used. A second answer or an unbranded one is refused and settings / `PI_KNOWLEDGE_WEBDAV_*` apply (T750).

Breaking: pi-knowledge is a pure Pi extension. It no longer depends on Drone or `@gyoungwe/plugin-api`.

- Two entries: `dist/index.readonly.mjs` (search, read, cite, hooks, `pi-knowledge:read`) and `dist/index.mjs` (writes). Plain Pi loads both; bot sessions select only the read-only entry.
- Configuration moves to Pi settings `pi-knowledge.*` (`dir`, `reviewMode`, `researchRoot`, `profile`, `depositMode`, `subagentPolicy`, `semantic`, `specialists`, `specialistModel`, `webdav`) with `PI_KNOWLEDGE_*` overrides. `DRONE_KNOWLEDGE_DIR`, `DRONE_REVIEW_MODE` and `DRONE_RESEARCH_WORKBENCH_ROOT` are still read until 2.0; the old Drone state directory is copied into `<agentDir>/pi-knowledge` once.
- WebDAV requires HTTPS except for `localhost`, literal `127.0.0.0/8` and `::1`, and literal IPv4 in `192.168.0.0/16`, `10.0.0.0/8` or `172.16.0.0/12`. Hostnames, noncanonical numeric IP spellings and IPv4-mapped IPv6 still require HTTPS.
- Moved from the Desktop runtime into Pi: WebDAV sync (`knowledge_cloud_sync`), Wiki review apply/reject/undo (`/obsidian-review`, `/obsidian-review undo`), tidy staging, and specialist model calls through `ctx.modelRegistry`.
- Removed: `plugin.manifest.json`, the `./host` export, the Desktop runtime, the managed index resource, delivery projection, the `ui/` package, experience search, and the `/drone-init` command (now `/pi-knowledge-init`).
- Tools carry `annotations`, `namespace: pi-knowledge` and `exposure: direct`.
