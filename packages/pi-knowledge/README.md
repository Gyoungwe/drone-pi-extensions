# @gyoungwe/pi-knowledge

**1.0.1** (released alongside `Drone v0.35.0`, tag [`pi-knowledge-v1.0.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-knowledge-v1.0.1)) is a pure Pi extension: no plugin manifest, Desktop runtime, host loader, UI package or Plugin API dependency. See [CHANGELOG](CHANGELOG.md).

A local knowledge Vault for Pi: search, read and cite Markdown notes with read receipts, keep
topic memory, propose and review Wiki updates, tidy the Vault, delegate bounded work to
specialists, and sync selected notes over WebDAV. The index runs in a `worker_threads` SQLite
worker (`lib/knowledge/runtime/worker.mjs`).

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.1.0 <2.0.0` (Pi `1.7.0+` recommended).

```sh
gh release download pi-knowledge-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-knowledge-1.0.1.tgz'
pi install ./gyoungwe-pi-knowledge-1.0.1.tgz
```

Or download `gyoungwe-pi-knowledge-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-knowledge-v1.0.1) and run `pi install /path/to/gyoungwe-pi-knowledge-1.0.1.tgz`. Drone `v0.35.0` bundles this release automatically.

Point it at a Vault in `~/.pi/agent/settings.json` (or the project's `.pi/settings.json`):

```json
{ "pi-knowledge": { "dir": "~/Vault" } }
```

Until `dir` is set, `knowledge_status` returns `{ "v": 1, "status": "unconfigured", "hint": … }`
and `/pi-knowledge-init` prints the same hint. Nothing guesses a Vault.

| Setting (`pi-knowledge.*`) | Environment override | Default |
|---|---|---|
| `dir` | `PI_KNOWLEDGE_DIR` | none (unconfigured) |
| `reviewMode` (`automatic` \| `strict`) | `PI_KNOWLEDGE_REVIEW_MODE` | `automatic` |
| `researchRoot` | `PI_KNOWLEDGE_RESEARCH_ROOT` | none |
| `profile` (`project` \| `literature` \| `hybrid`) | `PI_KNOWLEDGE_PROFILE` | `hybrid` |
| `depositMode` (`run-only` \| `verified` \| `rich`) | `PI_KNOWLEDGE_DEPOSIT_MODE` | `verified` |
| `subagentPolicy` (`none` \| `read-local`) | `PI_KNOWLEDGE_SUBAGENT_POLICY` | `read-local` |
| `specialistModel` (`provider/id`) | `PI_KNOWLEDGE_SPECIALIST_MODEL` | the session's model |
| `specialists` (`{ mode, …limits }`) | — | automatic, built-in limits |
| `semantic` (provider config) | — | disabled |
| `webdav.{endpoint,username,password,folder}` | `PI_KNOWLEDGE_WEBDAV_*` | not configured; folder `Pi-Knowledge` |

Precedence: environment > project settings > global settings > default. **Renamed variables:**
`DRONE_KNOWLEDGE_DIR` (the old Drone state directory; its `binding.json` names the Vault),
`DRONE_REVIEW_MODE` and `DRONE_RESEARCH_WORKBENCH_ROOT` are still read until 2.0 — rename them to
the keys above. While `DRONE_KNOWLEDGE_DIR` is set (even next to `pi-knowledge.dir`), the full entry
copies that old Drone state directory into the data directory on start (never `binding.json`;
existing files win; `legacy-migrated.json` is written after a complete copy, so an interrupted copy
is retried).
An unset WebDAV folder falls back to an existing pre-1.0 `Drone-Knowledge` folder until 2.0.
The WebDAV endpoint must be a bare `https://host[:port]/` origin (no path, no `user:password@`). Plain
`http://` is allowed only for `localhost`, literal `127.0.0.0/8` or `::1`, and literal IPv4 addresses
in `192.168.0.0/16`, `10.0.0.0/8` or `172.16.0.0/12`; all other addresses and hostnames require
HTTPS. Hostnames are never resolved. Decimal, octal, hexadecimal and IPv4-mapped IPv6 spellings are
not accepted as local addresses. Basic auth over HTTP is therefore limited to loopback and private
LAN hosts. The password comes from `pi-knowledge:credential`, `webdav.password` or the environment
and never appears in `details`. Sync never deletes; a `resolution` that overwrites a divergent note
(local on `pull`, remote on `push`) asks the user first and is refused without a UI.

Data lives in `<agentDir>/pi-knowledge/` (`~/.pi/agent/pi-knowledge/`): the index per Vault,
review records, topic memory, tidy plans, answer metrics and writer leases. The read-only entry
writes only its index cache and writer leases there; both refuse any path that resolves outside
that directory. Everything else is written by the full entry.

## Entries

| Entry | What it is |
|---|---|
| `dist/index.readonly.mjs` | Owns the runtime and the session: read tools, hooks (publication gate, read receipts, topic hints), `/pi-knowledge-init` and the `pi-knowledge:read` topic. Never writes user data. Bot sessions select only this file: `{ "packages": [{ "source": "/path/to/gyoungwe-pi-knowledge-1.0.1.tgz", "extensions": ["dist/index.readonly.mjs"] }] }` (no leading `./`). |
| `dist/index.mjs` | Only the writing tools, `/obsidian-review` and the write topics. It owns every Vault/state write and lends them to the read-only entry's session through the package-private `pi-knowledge:session.attach` topic, so it needs the read-only entry loaded too (it says so if not). |
| `dist/lib.mjs` (package `"."` export) | Library: the read-topic contract types and constants. Registers nothing. |

Both entries are in `pi.extensions`; plain Pi loads both and gets the full feature set.

## Tools

All tools carry `namespace: { name: "domain.knowledge-base" }` and `exposure: "deferred"`: in
plain Pi enable `tool_search` (`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or
pair with `drone-harness` to activate the domain automatically.

| Entry | Tools | Annotations |
|---|---|---|
| read-only | `knowledge_status`, `knowledge_search`, `knowledge_health_check`, `research_prepare_knowledge`, `research_topics`, `research_resume_topic`, `research_read_knowledge`, `research_restore_evidence`, `research_search_knowledge`, `research_search_explainers`, `research_knowledge_status`, `research_wiki_review_status` | `readOnlyHint: true` |
| full | `research_update_topic`, `research_archive_topic`, `research_maintain_knowledge`, `research_archive_explainer`, `knowledge_tidy_plan` | write |
| full | `research_propose_wiki_update` | write, `destructiveHint` (may apply automatically) |
| full | `research_delegate_knowledge` | write, `openWorldHint` (calls a model) |
| full | `knowledge_cloud_sync` | write, `destructiveHint`, `openWorldHint` |

Commands: `/pi-knowledge-init` (read-only entry), `/obsidian-review [id]` and
`/obsidian-review undo [id]` (full entry; the user confirms each apply, reject or undo).

`research_search_knowledge` accepts `scope_mode`: `project-only` returns only the current project,
`project-first` ranks project notes before shared notes and uses shared notes only when project hits
do not fill the requested limit, and `all` searches every indexed scope. Omitting it keeps the
existing shared-plus-current-project behavior. The `pi-knowledge:read` search input also accepts
`projectAliases`, an explicit list of project IDs or Vault-relative `Projects/<id>` paths; aliases
are never inferred, are limited to 32 valid project IDs, and reject traversal, absolute paths,
backslashes, and other malformed values. `scope_mode` and `projectAliases` carry through
`research_read_knowledge` and its link context, so follow-up reads stay inside the selected scope.
Search hits expose `scope`, `matchedScope`, `projectId` when available, and the raw lexical BM25
value as `lexicalScore`.

Specialists (`research_delegate_knowledge`) call the session's model through
`ctx.modelRegistry`. Explainer archiving still needs a host that publishes explainers; plain Pi
reports it as not configured.

## Skills

`skills/research-vault` is a pinned skill (`metadata.pin: true`, `metadata.domain:
knowledge-base`): setup hint, read order, write tools and strict mode in under 2 KB; setup,
evidence, writing and delivery details live in `references/`. `skills/research-show-me` writes
explainers.

## Contract for Drone and other consumers

- **Tool results.** `details` is a plain object whose first key is `v: 1`; a list result is
  `{ v: 1, items }`. The text content is the same object as JSON. Invalid input throws (`isError`).
- **Settings, not grants.** The harness writes the user's Vault, review mode and WebDAV endpoint
  into the `pi-knowledge` settings key; the extension never checks whether it runs in Drone.

### Events

| Topic | Direction | Payload | Nobody answers |
|---|---|---|---|
| `pi-knowledge:read` | host → read-only entry | see below | — |
| `pi-knowledge:review` | host → full entry | see below | — |
| `pi-knowledge:tidy` | host → full entry | see below | — |
| `pi-knowledge:credential` | extension → host | `{ v: 1, kind: "webdav", endpoint (origin only), reply }`, frozen (request and `reply`); answer `reply({ [CREDENTIAL_BRAND]: true, v: 1, username, password })` (may be a Promise) or `reply(null)`, where `CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-knowledge/credential@1")` and the answer type `CredentialReply` are exported by the `"."` library (same brand shape as `pi-research:credential`) | settings / `PI_KNOWLEDGE_WEBDAV_*`; else `knowledge_cloud_sync` reports `not_configured`. An answer without the brand, or more than one answer, is refused: nothing from the bus is used and settings / environment apply. Only answers given synchronously inside the listener count. A branded `v: 1` answer without a username or a string password is an error. |
| `pi-knowledge:session.attach` | **package-private** | full entry ↔ read-only entry | Hosts must neither subscribe nor answer. |

Request topics follow conventions §3: the payload carries `v: 1` and `reply`; the entry answers
synchronously with a Promise of `{ v: 1, query | action, result }` that rejects with an `Error`
on failure. Unknown `v` is ignored (no reply). `cwd` (optional) selects the knowledge project
(`.pi/research-workspace.json` or the directory identity); without it reads stay in the shared Vault.

`pi-knowledge:read` queries (`{ v: 1, query, input, cwd?, reply }`; types in `dist/lib.d.ts`):

| `query` | `input` | `result` |
|---|---|---|
| `binding` | — | `{ vaultId, revision, vault } \| null` (pi-core uses this instead of `DRONE_KNOWLEDGE_DIR`) |
| `overview` | — | `KnowledgeOverview` |
| `search` | `{ query, revision, limit?, scopeMode?, projectAliases? }` | `KnowledgeSearchResult` |
| `readNote` | `{ path, revision, startLine?, expectedHash? }` | `KnowledgeReadNoteResult` |
| `links` | `{ path, revision }` | `KnowledgeLinksResult` |
| `graph` | `{ revision, limit?, view?, mergeMirrors? }` | `KnowledgeGraphResult` |
| `jobs` | `{ revision, offset?, limit? }` | `KnowledgeJobsResult` |
| `recentByCategory` | `{ revision, limit? }` | `KnowledgeRecentByCategoryResult` |
| `reviews` / `previewReview` / `reviewHistory` | `KnowledgeReviewsInput` / `KnowledgePreviewReviewInput` / `{ revision }` | the matching result type |
| `tidyPlans` / `tidyFiles` / `tidyHistory` | `{ revision }` / `{ revision, planId, category?, offset?, limit? }` / `{ revision }` | stored plan summaries, file diffs, batch history |

`revision` is the binding revision from `overview`/`binding` (a digest of the bound settings); a
changed Vault or binding setting rejects with "binding changed".

`pi-knowledge:review` (`{ v: 1, action: "apply" | "reject" | "undo", input, cwd, reply }`):
`apply`/`reject` take `{ revision, id, expectedProposalHash }`, `undo` takes `{ revision, id,
expectedHash }`. `pi-knowledge:tidy` (`{ v: 1, action: "apply" | "moves" | "undo", input, cwd,
reply }`) applies a staged plan batch, runs its moves (plain Pi has no batch-move port, so moves
stay suggestions) or undoes a batch. Both run only for an explicit user decision in the host UI.

### Session records

Unchanged formats (renaming would orphan existing sessions): recovery checkpoints
`appendEntry("drone-knowledge-recovery-v1")`, hidden navigation messages
`drone-knowledge-navigation`/`-specialists`/`-topic-memory`, review replies `obsidian-review`,
note frontmatter `drone-note/1`.

Current-turn `drone-route-hint` (`details.domains`) and `drone-context-recall`
(`data.recallGate.needVault`) entries take precedence over local navigation keywords. Plain Pi
falls back to the local check when neither harness entry exists. A failed navigation appends a
redacted `drone-knowledge-navigation` record with `{ v: 1, status: "error", errorKind }`, where
`errorKind` is `prepare_failed`, `vault_unavailable` or `timeout`; it contains no prompt, Vault
text, path or exception message.

## Not available in plain Pi

- Explainer archiving (`research_archive_explainer`, automatic Show Me) needs a host explainer
  publisher and workspace config; plain Pi reports the missing host.
- Batch moves in tidy (no undoable move port); text fixes apply.
- Experience search (host-recorded terminal-job experiences) was removed with the host loader.
- The Drone task runtime, acceptance verifier and context-eviction bridges still use pi-core's
  `drone:*` topics; without pi-core they stay idle.

`npm run check` runs the build check (including the read-only entry's write-API scan), the
typecheck, tests and a packed install that runs a real SDK session with both entries in both load
orders and with only the read-only entry. `npm run smoke:pi-cli-extensions` at the repository root
installs it with the real Pi CLI, calls `knowledge_status` and repeats with only the read-only
entry selected.
