# @gyoungwe/pi-knowledge

Knowledge/Vault tools for official Pi, with an optional Drone Desktop knowledge workspace in the same package. **0.5.1 is an unpublished patch candidate.** The latest release is 0.5.0. 0.5.1 declares the two read-only hooks as `read`, searches without a project when no project directory is granted, and declares `background-model-spend`. 0.5.0 added the read-only `research_wiki_review_status` tool to host child sessions; the Pi tools and Vault formats are unchanged.

`pi.extensions` points only to the self-contained `dist/index.mjs`; the worker lives in `lib/knowledge/runtime`. Native Pi does not import the UI, React, Electron or Drone private modules. `plugin.manifest.json` additionally declares `ui/plugin.json`, whose independent `drone-knowledge-ui` contribution exports the read-only knowledge page and an explicit unavailable surface for features awaiting migration. React stays external and is provided by Desktop; the read-only entry and scoped styles are bundled in `ui/bundle.js`; the retained graph source is not loaded by this entry.

`knowledge_health_check` is a read-only Vault health check (report schema `knowledge-health/1`): whole-Vault counts per category plus one page of findings, each with a consequence and whether the first tidy release can fix it; `section: "index-problems"` pages through every index read failure.

`knowledge_tidy_plan` plans a Vault tidy (`knowledge-tidy/1`) from the same inventory: Obsidian frontmatter fields (`title`, `tags`, `aliases`; no Drone-only fields), encoding (non-UTF-8, BOM, mixed line endings only), link syntax (relative Markdown, Notion `%20`/ID and Logseq `%2F` links become `[[ ]]`), Logseq page properties (offered, and reported by the health check, only when the inventory finds a Logseq graph, and unchecked by default: in an Obsidian Vault `key:: value` is a Dataview field and stays), opt-in whitespace formatting, and a move list. The moves carry their link edits for notes and attachments alike (`[[a/b.md]]`, `![[img.png]]`, Markdown links and images, HTML `src`/`href`); a move that would still break a link — no safe target, a note the plan may not change, another project's note (counted, never named) or an unreadable note — is listed for the user instead, and `tidyMoves` holds back any move whose link edit no longer fits its note. Every file keeps its category invariant (body hash, link-token-only or whitespace-only changes) or is skipped. The primary session stages the plan in plugin-private state (`toolEffects: write`, never the Vault); the read-only knowledge bot gets the summary only. The same Vault and categories always give the same plan ID. Applying is not a model tool: the Desktop runtime operations `tidyPlan`, `tidyPlans`, `tidyFiles`, `tidyApply` (≤50 files per batch, `expectedHash` writes, read-back, originals backed up in plugin state, files edited in the last 5 minutes deferred), `tidyMoves` (one `files.moveBatch` list when the host has it, otherwise suggestions), `tidyHistory` and `tidyUndo` (batch or file; files edited since are never overwritten; a move batch goes back together with its link edits, and not at all while one of those notes has changed since) serve the knowledge panel and the host after the user confirms.

Until a Vault is bound, `knowledge_status` returns `{ "status": "unconfigured", "next": "/drone-init" }`. Installation never creates a Vault implicitly or changes existing `.pi/` or Vault formats. Task tools belong to pi-core; the research-workflow skill belongs to pi-research.

The source and worker build are owned here. `npm run build` rebuilds native bundles, declarations and UI from this package; `build:check` verifies hashes and independently rebuilds UI for comparison. `npm run check` includes native and UI types/tests plus packed native extension and clean UI installation smoke tests. The native smoke dispatches native/internal status through real official SDK sessions with an offline deterministic provider, verifies configured shutdown releases the local writer lease, and restarts the packed default entry. These checks do not replace formal installed-app acceptance.

The moved UI source, tests and styles retain Git ancestry through `git mv` from desktop-ui-pack (and its earlier non-squashed Drone subtree import). The 0.3.0 desktop-ui-pack companion now provides only the research status panel. **Before enabling this candidate, disable or remove desktop-ui-pack 0.2.0**, which still owns the historical knowledge contributions. Do not enable those old contributions alongside this package. The public 0.2.0 artifact is unchanged; rollback disables this candidate UI and reinstalls/re-enables the prior package while preserving Vault and binding data.

This is a partial P2 migration. The candidate Desktop UI and complete managed native knowledge interface now share one isolated read owner and index resource. A same-tar SDK workflow covers prepare/read/search, an evidence specialist tool loop, exact answer checking, durable recovery records and final publication; this standalone workflow requires a genuinely absent or disabled task service, while the task-owner composition remains incomplete. Review lists, exact previews, apply/reject, history and undo use that owner's Wiki algorithms, project scope and source/proposal/binding revisions; writes require separate state and Vault grants. Review and semantic settings also use scoped broker ports and CAS revisions.

Wiki candidates are reviewed by the user (or saved under the automatic review mode); there is no model reviewer. History entries recorded by earlier versions with `reviewMethod: "model"` remain listed and undoable. Full research hooks, publication authority and remaining domain writes are not yet supplied by this Desktop adapter. The published UI 1.x compatibility methods remain real until their consumers migrate. See [migration evidence](../../docs/knowledge-ui-co-package-2026-10-26.md).

`npm run test:styles` checks light/dark computed styles and host sibling isolation in a fresh headless Chromium profile. Set `DRONE_UI_TEST_BROWSER` for the executable and optionally `DRONE_UI_TEST_HOST_CSS` for compiled host styles. Fixture checks are not formal GUI acceptance.

The candidate declares `application-state` for its existing configuration/index directory and the local writer coordination root `~/.drone/runtime-leases/knowledge-writers`. This is not permission to access the whole home directory. Temporary-Vault acceptance has exercised explicit file/state/resource grants; formal installed-app grants remain to be verified. Explicit runtime owners reserve canonical Vault and index identities in that shared local directory and release only after actual worker exit; no lock is written into the Vault. Cross-user/multi-machine sharing is not covered, and crash residues require explicit recovery rather than PID-based deletion. The candidate default CLI now creates an explicit owner and releases its lease on SDK shutdown. The old Desktop compatibility pool still does not enable leases. The new Desktop read adapter instead uses the host resource manager’s real owner reservation. Native sessions share an owner while keeping tickets, proof identities and cancellation separate; The new Desktop read UI and its two native tools share their granted read owner; full research/native hooks must still join that resource model. The owner reservation survives worker failure until accepted owner operations drain. Direct legacy domain factories remain outside that owner lifetime. Full native/UI ownership remains incomplete P2 work.

The candidate UI declares `droneUi: 2`: v1-only hosts must reject it before loading. Desktop native/runtime/resource support requires the unpublished Plugin API 1.3 candidate. The source dependency minimum is now `^1.3.0`; release must first publish and verify that API candidate. Private tarball overrides are not evidence of a public registry installation.

## 0.3.0 source candidate

Desktop runtime modules:

- `src/desktop/runtime.ts` composes the shared services and runtime entry.
- `src/desktop/review-operations.ts` registers review and settings operations.
- `src/desktop/native-session.ts` constructs managed native sessions. A host child session (`drone.nativeChildSessions: "read-only"`) gets only the read tools, including `research_wiki_review_status`, which lists or previews staged Wiki updates and cannot approve or publish them.

### Cloud (WebDAV)

The managed runtime adds `cloudStatus`, `cloudProbe`, `cloudInitialize`, `cloudRead`,
`cloudWrite` and `cloudSync`. `src/desktop/cloud-contract.ts` owns their JSON schemas
and types; `cloud-runtime.ts` registers them and `cloud-capabilities.ts` adapts the
domain ports to caller-scoped host capabilities. Sync is manual and transfers only
explicitly selected notes, with preview/binding checks, CAS and write readback.
`cloud-endpoint.ts` resolves and validates the host's endpoint metadata at the
capability boundary. Each operation reads `config.endpoint` afresh for the `webdav`
slot; its answer supplies both the service origin and every request destination.

The cloud UI lives in Knowledge settings; set its password in Drone's plugin credentials settings.

Enter the host-kept WebDAV password in Drone settings → UI plugins → Plugin
credentials. The host's `DRONE_WEBDAV_PASSWORD` overrides the saved password; the
plugin never reads either value. This flow requires a host supporting
`authentication: "http-basic-digest"`; older hosts report unavailable without any
network request. The endpoint also requires host support for `config.endpoint`;
unsupported hosts cannot perform cloud operations. Invalid `DRONE_WEBDAV_ENDPOINT`
configuration disables operations without falling back to the default or sending
requests. A host endpoint-change error requires refreshing status before retrying.
Knowledge settings displays the effective origin and its default/environment
source separately from the password source, even without a configured password.
Status never probes. Defaults remain `http://10.126.126.1:8080`,
username `gaoyangwei`, folder `Drone-Knowledge`. **Plain HTTP does not encrypt
credentials or note contents in transit.** Network writes use the host's existing
approval dialog; local pull writes require the selected writable Vault root.

Knowledge category counts and recent-note groups now share one rule: explicit frontmatter type takes precedence, then the nearest recognized category directory, then filename keywords for untyped notes. A method named `mapping-tools.md` remains a method; a typed concept is not relabeled from its filename. This is a local source candidate, not an npm publication claim.

Scientific claim comparisons preserve missing conditions and unknown directions
as unresolved. Only comparable observations with explicit opposite directions
produce a conflict candidate; text similarity alone cannot establish one.
Versioned comparisons retain both source hashes and unresolved conditions across
restarts without promoting earlier records to scientific verification.

Automatic topic-memory capture after a summary consumes the exact body-bound
claims returned by a reviewed host delivery. It checks the final body, claim-set
and source hashes instead of accepting the model's original tool arguments.
Absent or stale delivery receipts leave that automatic capture unavailable;
ordinary knowledge reading and candidate memory remain separate capabilities.

Explicit experience navigation is available through the existing
`research_search_knowledge` tool with `kind:"experiences"`, a `workflow` and a
`host_id`. It reuses the current Vault/project's existing experience store and
filters by the supplied workflow and host. Results keep `navigationOnly:true`,
`evidenceEligible:false` and `instructionEligible:false`; this mode does not
automatically inject memory or turn a previous repair into an execution plan.

The managed `knowledge.failure-candidates` service (v1) exposes `recordFailureCandidate`
and `queryFailureCandidates`. The runtime resolves the project and bound Vault from
the caller and stores the candidate queue under `failure-candidates/<vaultId>/<project>.json`
in the granted application-state root. Recording takes `failureCode`, `subject`,
`scopeKind`, `summary`, `provenance` and optional `reason`, `nextHint` and `tags`.
The result gives the revision, candidate and `created`, `merged` or `duplicate`
classification. Query takes an object with an optional `limit` from 1 to 16 and
returns the revision and live candidates, ordered by effective weight and recency.
The `./host` export `createFailureCandidateStore` also supports native Pi state at
`<knowledgeDir>/<vaultId>/failure-candidates/<project>.json`. Both paths record bounded,
redacted diagnostic metadata with navigation-only eligibility.

The 0.3 specialist thinking default intentionally changes from the old 0.2.1 implicit medium fallback: without an explicit role thinking preference, it inherits the actual parent selection (including high or off). An explicitly configured role thinking level takes precedence even when the role uses the parent model. Invalid configured values fail closed; role token/turn budgets are unchanged. No new thinking setting or requestedThinking parameter is introduced.

Upgrading from 0.2.0/0.2.1 to 0.4.0: the `/knowledge-migrate-recovery` command
and its legacy checkpoint adoption are removed. Old `drone-knowledge-recovery-v1`
session entries stay untouched on disk and are simply not read by Desktop managed
sessions, so an unmigrated 0.2.x session resumes without its historical read
window and must reread notes before publication. To keep that history, install
0.3.1, run `/knowledge-migrate-recovery` once in the old session, then upgrade.
Managed actual-context eviction and a later genuine reread remain separate
unfinished work.

## Semantic candidate benchmark

Run `npm run bench:semantic -- [--sizes 1000,10000,100000] [--dims 64,384,768] [--queries 20] [--repeat 3] [--chunks-per-note 4] [--seed 1] [--out <file>]`. Sizes and dimensions form a matrix; each cell runs in its own Vitest process. The report records its dataset SHA-256, scan count, recall, p50/p95/mean query time, build time, database bytes and peak RSS, plus runtime and machine details. Recall@5 and recall@12 are the average overlap with the float64 brute-force top paths divided by 5 and 12; p95 uses nearest-rank percentile over all query/repeat timings. The benchmark is excluded from `npm test` and CI. Run the full 1k/10k/100k × 64/384/768 matrix separately on the reference machine without other heavy workloads.
