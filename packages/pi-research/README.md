# @gyoungwe/pi-research

**1.1.0** is a pure Pi extension: no plugin manifest, Desktop runtime, `/host` export, UI package or Plugin API dependency. See [CHANGELOG](CHANGELOG.md).

Evidence-gated research for Pi: search and read bounded local sources with hash-checked read
receipts, answer only from two or more read sources, deposit source-linked candidate notes, track
research runs with a persisted evidence gate, list connector declarations, and save papers to
Zotero. Nothing here claims scientific verification (`scientificallyVerified: false` throughout).

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.9.0 <2.0.0` (uses Pi 1.9 `systemPromptOptions.sections` to preserve Prompt Cache).

```sh
gh release download pi-research-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-research-1.0.1.tgz'
pi install ./gyoungwe-pi-research-1.0.1.tgz
```

Or download `gyoungwe-pi-research-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-research-v1.0.1) and run `pi install /path/to/gyoungwe-pi-research-1.0.1.tgz`. Drone `v0.35.0` bundles this release automatically.

Everything except `web_search` works without configuration; that tool needs credentials for its
search model's provider (by default `DEEPSEEK_API_KEY` or `/login`). Settings live under the `"pi-research"` key of Pi
settings; an environment variable overrides each key (environment > project > global > default).

| Setting | Environment | Default | Used for |
|---|---|---|---|
| `sourceDir` | `PI_RESEARCH_SOURCE_DIR` | `research-sources` | Workspace-relative directory `research_search_sources` reads when a call names none. |
| `extraSourceDirs` | `PI_RESEARCH_EXTRA_SOURCE_DIRS` (`path.delimiter`-separated) | `[]` | Read-only global source directories (e.g. a local Zotero PDF library) allowed across workspaces for `research_search_sources`, `research_read_source`, and `research_read_pdf_pages`. Expands `~`, validates realpath, and hard-blocks filesystem/home roots and sensitive directories (`~/.pi`, `~/.ssh`, `/etc`, etc.). |
| `contactEmail` | `PI_RESEARCH_CONTACT_EMAIL` | none | Unpaywall / OpenAlex polite pool (library `resolveOpenAccess`). `UNPAYWALL_EMAIL` still works. |
| `searchModel` | `PI_RESEARCH_SEARCH_MODEL` | `deepseek/deepseek-flash` | `provider/model` that `web_search` asks to search the web; see "Web tools". |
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

Every tool is `exposure: "deferred"`: local research, connector, web and literature tools use
`namespace: { name: "domain.literature-web" }`, and the three Zotero tools (`research_zotero_*`)
use `namespace: { name: "domain.knowledge-base" }`. In plain Pi enable `tool_search`
(`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or pair with `drone-harness` to
activate domains automatically.

| Tool | Entry | Annotations | Used for |
|---|---|---|---|
| `research_search_sources` | read-only | read-only | Find local sources; discovery only. |
| `research_read_source` | read-only | read-only | Bounded excerpt with hash and read receipt. |
| `research_answer_sources` | read-only | read-only | Evidence packet from ≥2 distinct read sources. |
| `research_status` | read-only | read-only | Session counts (searches, reads, deposits). |
| `connector_list`, `connector_get` | read-only | read-only | Eight in-memory connector declarations. |
| `research_zotero_status` | read-only | read-only, `openWorldHint` | Zotero desktop reachability, Web API / local write channels; never shows a key. |
| `web_search` | read-only | read-only, `openWorldHint` | Search the web through the search model; answer plus `{title, url, snippet}` sources per query. |
| `fetch_content` | read-only | read-only, `openWorldHint` | Readable text of one public page; refuses private, loopback and link-local targets, also after redirects. |
| `literature_search` | read-only | read-only, `openWorldHint` | Public PubMed and Crossref metadata with per-index receipts. |
| `literature_fulltext` | read-only | read-only, `openWorldHint` | Legal OA full text via Europe PMC JATS XML (`/{pmcid}/fullTextXML`) with section-level extraction and Unpaywall OA metadata fallback. |
| `citation_verify` | read-only | read-only, `openWorldHint` | Three-source cross-verification (Crossref, OpenAlex, Europe PMC) of 1–25 citations for fake DOIs (404), metadata mismatches, retractions, concerns and errata. |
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

### Web tools

`web_search{query?, queries?, numResults?, recencyFilter?, domainFilter?}` takes the parameters of
pi-web-access's `web_search` (without its provider, curator and proxy options), so either package
can serve the same calls. It does not call a search API itself: it asks the search model, through
`ctx.modelRegistry.complete`, to search with its provider's built-in web search. Only the query,
the recency filter and the domain filter are sent, never the conversation. Supported adapters:
DeepSeek (`deepseek_web_search` server tool, Chat Completions, thinking off), generic
OpenAI-compatible Chat Completions (`openai-completions`, e.g. custom proxies such as `strata`),
and OpenAI Responses (`openai-responses` / `azure-openai-responses` / `openai-codex-responses` via
`web_search_preview`). Sources come from the provider's own citation/search result fields
(`server_tool_calls`, `annotations[].url_citation`, `search_results`, `citations`, or Responses
`output[]`), not from ungrounded answer text; cited ones come first. `details` is
`{v, status: "ok", searchModel, searches: [{query, answer, results}]}`. Missing model, credentials,
invalid/credential-bearing `baseUrl`, or unsupported API return `status: "not-configured"`;
OpenAI-compatible models that reject web search or reply without citations return
`status: "unsupported"`; upstream/network failures return `status: "unavailable"` with redacted
diagnostics, all with actionable `reason`, `fix`, and `alternatives` (`literature_search`,
`fetch_content`).

`fetch_content{url, maxChars?}` (moved from Drone's `webfetch`) fetches one http(s) page, follows
up to five redirects and checks every hop: the host must resolve only to public addresses
(198.18.0.0/15, the fake-ip range of DNS proxies, also passes). HTML becomes markdown from the
main/article region; JSON and text stay as they are; binary types are not decoded; the body is
capped at 2 MiB and the text at `maxChars` (default 30000). The connection checks the address it
connects to again, so a name that rebinds to a private address after the first check is refused.
Requests go out directly through node:http(s); proxy environment variables are not used.

`literature_search{query, source?, providers?, years?: {from?, to?}, limit?}` accepts public terms only.
The Pi tool queries PubMed and Crossref only (bare DOIs go directly to Crossref), never follows redirects,
paces PubMed requests at 350 ms and bounds network calls to 12 seconds. Only cite DOIs returned by the index.
`limit` is 1–50 hits per
provider (default 10). `details.receipts` holds one receipt per provider; the call fails only when
every provider fails.

`literature_fulltext{pmcid?, pmid?, doi?, sections?, maxChars?}` resolves a paper to its Europe PMC
JATS XML (`/{pmcid}/fullTextXML`), extracts structured sections by matching both `@sec-type` and
`<title>` (returning the full `outline` plus filtered/assembled text capped at `maxChars`, default
18000), and falls back to Unpaywall/Europe PMC legal OA metadata when JATS XML is unavailable.

`citation_verify{citations: [{doi?, pmid?, title?, firstAuthor?, year?, volume?, issue?, pages?}]}`
verifies 1–25 citations across Crossref Works API (`updated-by`, `update-to`, `relation`), OpenAlex
(`is_retracted`) and Europe PMC (`pubTypeList`, `commentCorrectionList`), returning per-citation
verdicts (`VERIFIED`, `RETRACTED`, `CONCERN`, `CORRECTED`, `MISMATCH`, `NOT_FOUND`, `UNVERIFIED`),
per-source status (`sourceStatus`), canonical metadata, field discrepancies and retraction/erratum
notices.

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
| `pi-research:credential` | pi-research asks, a harness answers | `{ v: 1, service: "zotero"\|"openalex"\|"ncbi"\|"semantic-scholar", reply(result \| Promise) }`; result `{ v: 1, service, apiKey?, libraryType?, libraryId?, localApiKey?, localServerId? }` **plus the brand mark `[CREDENTIAL_BRAND]: true`**, where `CREDENTIAL_BRAND = Symbol.for("@gyoungwe/pi-research/credential@1")` (exported by the package's `"."` library); for `"openalex"`, `"ncbi"`, and `"semantic-scholar"`, `result.service` must match the requested `service` | Each returned field wins over environment and settings; without an answer they apply (Zotero tools report "not configured", while `literature_search`, `citation_verify` and `resolveOpenAccess` fall back to keyless public queries). An answer without the brand mark, with a mismatched `service`, or a second answer from another extension, is refused and dropped: environment, settings or keyless fallback apply as if nobody answered, and `research_zotero_status` reports `harness: "refused"`. The bus is shared, so only one branded answer from the harness is trusted; the request is frozen so no listener can swap `reply`; API keys are stripped from all URLs, errors and returned payloads. |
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
calls every read-only tool.
