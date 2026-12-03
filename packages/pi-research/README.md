# @gyoungwe/pi-research

**1.0.0 is an unpublished major candidate** (latest release 0.4.1). It turns the package into a
pure Pi extension: no plugin manifest, Desktop runtime, `/host` export, UI package or Plugin API
dependency. See [CHANGELOG](CHANGELOG.md).

Evidence-gated research for Pi: search and read bounded local sources with hash-checked read
receipts, answer only from two or more read sources, deposit source-linked candidate notes, track
research runs with a persisted evidence gate, list connector declarations, and save papers to
Zotero. Nothing here claims scientific verification (`scientificallyVerified: false` throughout).

## Install and configure in plain Pi

```sh
pi install npm:@gyoungwe/pi-research
```

Everything works without configuration. Settings live under the `"pi-research"` key of Pi
settings; an environment variable overrides each key (environment > project > global > default).

| Setting | Environment | Default | Used for |
|---|---|---|---|
| `sourceDir` | `PI_RESEARCH_SOURCE_DIR` | `research-sources` | Workspace-relative directory `research_search_sources` reads when a call names none. |
| `contactEmail` | `PI_RESEARCH_CONTACT_EMAIL` | none | Unpaywall / OpenAlex polite pool (library `resolveOpenAccess`). `UNPAYWALL_EMAIL` still works. |
| `replyLanguage` | `PI_RESEARCH_REPLY_LANGUAGE` | English | Language of the library's Cloudflare card (`cloudflareAskCopy`). |
| `zotero.apiKey`, `zotero.libraryType`, `zotero.libraryId` | `ZOTERO_API_KEY`, `ZOTERO_LIBRARY_TYPE`, `ZOTERO_LIBRARY_ID` (or `ZOTERO_USER_ID`) | none | Zotero Web API. |
| `zotero.localApiKey`, `zotero.localServerId` | `ZOTERO_LOCAL_API_KEY`, `ZOTERO_LOCAL_SERVER_ID` | none | Zotero 10 local writes. |

The old names `DRONE_RESEARCH_SOURCE_DIR`, `DRONE_CONTACT_EMAIL` and `DRONE_REPLY_LANGUAGE` are
still read, below the new names and settings, until 2.0.0; the full entry tells the user at
session start to rename them. Zotero keeps its own variable names. Prefer the environment (or a
harness, see Events) over settings files for keys.

Research run artifacts default to `<workspace>/results/`; an optional
`<workspace>/.pi/research-workspace.json` supplies `resultsRoot`, `obsidianVault` and
`knowledgeBindingRevision`. Notes go to `<workspace>/.pi/research-notes/`. The package keeps no
data under `~/.pi/agent`.

PDF sources are parsed in-process by pdf.js (`pdfjs-dist`, a regular dependency installed with
the package, never copied into the entries). The text carries `[[page:N]]` markers; only pages in
a read receipt may be cited with `#page=N`.

## Entries

| Entry | What it is |
|---|---|
| `dist/index.readonly.mjs` | Registers every read-only tool below and answers the `pi-research:read` topic. A bot session selects it alone: `"extensions": ["dist/index.readonly.mjs"]` (no leading `./`). |
| `dist/index.mjs` | Registers only the four tools that write, plus the research-run hooks (`tool_call`, `tool_execution_*`, `message_*`, `before_agent_start`, `session_shutdown`). |
| `dist/lib.mjs` (package `"."` export) | Library API below. Registers nothing and has no default export. |

Plain Pi loads both entries; they never register the same tool. They share no memory: the deposit
tool finds earlier reads in the session branch (`research_read_source` details).

## Tools

All tools are `exposure: "direct"` (plain Pi keeps `tool_search` off, so a deferred tool would be
unreachable) and `namespace: { name: "pi-research" }`.

| Tool | Entry | Annotations | Used for |
|---|---|---|---|
| `research_search_sources` | read-only | read-only | Find local sources; discovery only. |
| `research_read_source` | read-only | read-only | Bounded excerpt with hash and read receipt. |
| `research_answer_sources` | read-only | read-only | Evidence packet from ≥2 distinct read sources. |
| `research_status` | read-only | read-only | Session counts (searches, reads, deposits). |
| `connector_list`, `connector_get` | read-only | read-only | Eight in-memory connector declarations. |
| `research_zotero_status` | read-only | read-only, `openWorldHint` | Zotero desktop reachability, Web API / local write channels; never shows a key. |
| `research_deposit_research_note` | full | writes workspace | Source-linked note under `.pi/research-notes`. |
| `research_loop` | full | writes workspace | Start/advance/complete a tracked research run (`fast_readonly` or `deep_research`). |
| `research_zotero_save` | full | `openWorldHint` | Create one item by exact DOI (dedup first). |
| `research_zotero_update` | full | `destructiveHint`, `openWorldHint` | Add an existing item to a collection, attach a link or upload a local PDF. |

**Zotero writes ask once.** Each save or update that would write first prepares a plan (channel,
target, DOI dedup), then asks the user with Pi's `ctx.ui.confirm`, showing the plan. That is the
only question: a harness must not ask again. Declined → `status: "cancelled"`,
`reason: "user-declined"`; no UI (print mode) → `reason: "no-ui-to-confirm"`; nothing is written
in either case. Writes go to Zotero desktop's connector when it runs, else to the Web API; updates
use Zotero 10 local writes when configured. A pi-subagent child (`PI_SUBAGENT_CHILD=1`) gets only
connector and Zotero status tools.

## Skill

`skills/research-workflow` is a pinned skill (`metadata.pin: true`, `metadata.domain:
research-planning`): the default research method in under 1.5 KB, with the domain table and the
tool, evidence and review rules in `references/`, read on demand.

## Contract for Drone and other consumers

### Tool results (`details`, `v: 1`)

Every result's `details` is a plain object whose first key is `v: 1`; the text content is the
same JSON (`research_loop` and the Zotero writes show a shorter text). Errors throw (`isError`).

- `research_search_sources`: `{ v, query, search_id, hits: Source[], count, read_required, remote_fallback }`,
  `Source = { source_id, title, uri, doi, path, hash }`.
- `research_read_source`: `{ v, ...Source, source_root, file, content, status: "read"|"already-read",
  read_receipts: [{ receipt_id, start_line, end_line }], read_receipt: { source_id, hash,
  receipt_id, start_line, end_line, page_start?, page_end? } }`. `source_root` and `file` are
  workspace-relative; the deposit tool relies on them.
- `research_answer_sources` (**citations**): `{ v, question, answer, citations: [{ ...Source, uri
  (with #page=N), read_hash, lines: [start, end], read_receipts: [{ …, content }], pages? }],
  source_count, evidence_gate, limitations }`. A host citation view renders `citations`.
- `research_status`: `{ v, searches, reads, deposits, answerable }`.
- `research_deposit_research_note`: `{ v, path, status: "written", source_ids, scientificallyVerified: false }`.
- `research_loop`: `{ v, run_dir, metadata, evidence_gate, receipt_journal, … }` (run state).
- `connector_list` / `connector_get`: `{ v, contractVersion: 1, connectors | connector }`.
- `research_zotero_status`: `{ v, runtime: "pi", connector, webApi, localWrite, note, harness:
  "none"|"accepted"|"refused" }` (how `pi-research:credential` was answered).
- `research_zotero_save` / `_update`: `{ v, status, doi, zoteroKey, channel, consent: { via:
  "pi-confirm"|"not-needed", approved? }, cards?: [LiteratureCard], next, … }`.

### Events (`pi.events`)

| Topic | Direction | Payload | Nobody answers / emits |
|---|---|---|---|
| `pi-research:read` | request → read-only entry answers | `{ v: 1, op: "runs.list"\|"runs.status"\|"runs.detail", workspace (absolute), project?, limit?, runDir?, runId?, reply(Promise) }` → `{ items, total }` / `{ item }` / run detail | Only the read-only entry answers; malformed or other `v` is ignored. A host research-runs view reads through this. |
| `pi-research:credential` | pi-research asks, a harness answers | `{ v: 1, service: "zotero", reply(result \| Promise) }`; result `{ v: 1, apiKey?, libraryType?, libraryId?, localApiKey?, localServerId? }` **plus the brand mark `[CREDENTIAL_BRAND]: true`**, where `CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1")` (exported by the package's `"."` library) | Each returned field wins over environment and settings; without an answer they apply; with none at all the Zotero tools report "not configured". An answer without the brand mark, or a second answer from another extension, is refused and dropped: environment and settings apply as if nobody answered, and `research_zotero_status` reports `harness: "refused"`. The bus is shared, so only one branded answer from the harness is trusted; the request is frozen so no listener can swap `reply`. |
| `pi-research:host.context-evicted` | a harness emits | `{ v: 1, sessionId, toolCallIds: string[] }` | The research breaker records context pressure; without it, none is recorded. |

The reply must be called synchronously inside the listener (it may pass a Promise). Fields may
be added without a version change; anything else bumps `v`, and both versions are accepted for
one major version.

### Library (`"."` → `dist/lib.mjs`)

The research core (`createResearchLoop`, `registerResearchExtension`, receipt journal, breaker,
fast path, delivery, run provenance, source archive and policy, open access), Zotero identity /
write / reconcile / setup algorithms, institutional access helpers (`loadInstitutionalConfig`,
`buildProxiedUrl`, …), connector registry and `drone-connector-receipt/v1` builders,
`createResearchHost` / `researchHostLoader`, `zoteroHostLoader`, `researchConfig`, and the topic
names `READ_TOPIC`, `CREDENTIAL_TOPIC`, `CONTEXT_EVICTED_TOPIC`. 0.x's `@gyoungwe/pi-research/host`
exports moved here; `createDesktopFailureCandidateSink` was removed.

## What plain Pi does not have

- **Institutional access.** Fetching through an institution needs a logged-in browser session
  (Drone's Electron partition); the package only provides the config and proxy URL helpers.
- **Task acceptance `zotero_item`.** 0.x provided it to the Drone task plugin through the managed
  runtime; it returns once pi-core defines its acceptance topic.
- **Knowledge failure candidates.** The research loops accept a `failureCandidateSink`, but the
  entries connect none.

## Checks

`npm run check` runs the typecheck, deterministic build (the read-only entry may import no
filesystem write API or child process), tests, a smoke that loads both entries through Pi's
resource loader, and real SDK sessions on Pi 1.7.0 and npm latest with an offline faux provider.
`npm run smoke:pi-cli-extensions` at the repository root installs it with the real Pi CLI and
calls every read-only tool. `migration-sources.json` records original source paths.
