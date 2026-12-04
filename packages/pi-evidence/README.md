# @gyoungwe/pi-evidence

**1.0.0 is an unpublished major candidate** (latest release 0.3.0). It turns the package into a
pure Pi extension: no plugin manifest, Desktop runtime, host loader or Plugin API
dependency. See [CHANGELOG](CHANGELOG.md).

Portable evidence contracts for Pi. The package is a read-only boundary: it validates
content-addressed artifact manifests, provenance and digest declarations, immutable checkpoint
and branch metadata, evidence capsules, and replay/import proofs. It does not read files, write
a ledger, create workspaces, execute a workflow, or inherit execution authorization. The caller
supplies bytes and persists validated records. Capsule blobs are passed as base64 strings or
`Uint8Array` values. Absolute paths, traversal, credential names, `.pi`/`.drone` state and
other private state labels are rejected at the contract boundary.

## Install and configure in plain Pi

```sh
pi install npm:@gyoungwe/pi-evidence
```

Nothing to configure: the package reads no settings or environment variables and keeps no data
directory. It needs no Drone host.

## Entries

| Entry | What it is |
|---|---|
| `dist/extension.mjs` | Full (write-capable) `pi.extensions` entry. Registers `evidence_capture` and subscribes to `pi-evidence:capture/v1` to hash verified workspace outputs and atomically write `evidence-manifest.json` and `evidence-capsule.json`. |
| `dist/index.readonly.mjs` | Read-only `pi.extensions` entry (zero filesystem write or process imports). Registers the four read-only validation tools below. A Drone bot child session selects it with the package resource filter `"extensions": ["dist/index.readonly.mjs"]`. |
| `dist/index.mjs` (package `"."` export) | Library: every validator, `createEvidenceCapsule`, `verifyAttestation`, `evidenceFailureCandidate`, … Registers no tools. |

## Tools

All tools set `namespace: { name: "domain.writing-review" }` and `exposure: "deferred"`. The four validation tools set `annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }`; `evidence_capture` sets `annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false }`. In plain Pi enable `tool_search` (`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or pair with `drone-harness` to activate the domain automatically.

| Tool | Used for |
|---|---|
| `evidence_capture` | Hashing verified analysis outputs inside the trusted workspace/runDir, self-validating manifest & capsule, and atomically writing `evidence-manifest.json` and `evidence-capsule.json`. |
| `evidence_validate_manifest` | Every artifact delivery and replay. |
| `evidence_verify_replay` | The replay comparison a session runs after re-execution. |
| `evidence_validate_analysis_plan` | Checking an `analysis_prepare_evidence` handoff before recording outputs. |
| `evidence_validate_capsule` | Importing an evidence capsule. |

## Contract for Drone and other consumers

- **Tool results (`details`, `v: 1`).** Every result's `details` is an object whose first key
  is `v: 1`; the text content is the same object as JSON.
  - `evidence_capture`: `{ v, manifestPath, capsulePath, checkpointId, manifest, capsuleSummary }`.
  - `evidence_validate_analysis_plan`: `{ v, valid: true, plan }`.
  - `evidence_validate_manifest`: `{ v, valid, errors, entries, totalBytes, verifications }`.
    (0.x returned the verification array with extra properties; `verifications` now holds it.)
  - `evidence_validate_capsule`: `{ v, valid: true, checkpointId, analysisId }`.
  - `evidence_verify_replay`: `{ v, status, detail, outputChecks, environmentMatched }`.
  - Invalid input throws, so Pi returns the tool result with `isError: true`.
- **Events.** The full entry (`dist/extension.mjs`) listens on `pi-evidence:capture/v1` (synchronous
  `claim()` + asynchronous `reply(promise)`) so sibling extensions such as `@gyoungwe/pi-analysis`
  can request evidence capture even without direct `ctx.executeTool`. The read-only entry emits and
  subscribes to no `pi.events` topic.
- **Library.** The `"."` export's validators and the formats below (`drone-evidence-capsule`,
  `drone-evidence-attestation`, `drone-analysis-evidence-plan` version 1) are the public API.

`npm run check` runs the typecheck, deterministic self-contained build, tests and a clean
tarball install that loads the package through Pi's resource loader. `npm run
smoke:pi-cli-extensions` at the repository root installs it with the real Pi CLI and calls
`evidence_validate_manifest`.

`evidenceFailureCandidate` formats replay, artifact-manifest, and capsule-import failures as
navigation diagnostics. The caller supplies an opaque receipt ID. The formatter uses fixed
summaries, so validator errors, artifact paths, and private source data stay with the caller.

## Portable contract policy

The pure contract keeps Drone's version-1 formats and `EVIDENCE_CAPSULE_LIMIT`
(64 MiB of artifact bytes). Checkpoint IDs hash the complete host snapshot,
including readiness and provenance, excluding only checkpoint lineage and
`analysis.provenance.lineage`. Host v1 lineage uses `schemaVersion: 1`,
`eventId`, optional `causationId` and `runAttemptId`; malformed envelopes are
rejected. The former `parentEventId` field has been removed. File order is part of identity; checkpoint
creation uses the host's lexical path order. Host v1 untagged provenance and
scientific review metadata are retained. Canonical JSON sorts object keys,
encodes explicit undefined properties as null, and ends with a newline.

`createEvidenceCapsule(checkpoint, blobs)` produces the exact private host v1
`drone-evidence-capsule`: `format`, `version`, full `checkpoint`, and `blobs`.
Private capsules support validation/import, branch descriptors and comparison
receipts. There is no publication/omission-list variant: legacy publications
are rejected. Import errors distinguish format, version, base64, checksum,
size, extra blobs and missing blobs. Empty files use empty base64 strings;
shared hashes store one blob, with every declared file size checked.

`createEvidenceCapsule(checkpoint, blobs, audience, exportedAt)` requires an
explicit ISO timestamp for `public` or `restricted` exports. These return the
host v1 `drone-evidence-attestation`, with exactly `format`, `schemaVersion`,
`audience`, `checkpointId`, `createdAt`, `exportedAt`, `files`, `blobs` and
`digest`. Files are sorted `{sha256, included}` records; paths, analysis IDs,
assays and kinds never enter the export. The author assigns artifact access
levels; invalid classifications are rejected, and unspecified levels are
private. Public exports include public bytes; restricted exports include
public and restricted bytes. Extra supplied source blobs are not exported.

The new public exports are `EvidenceAttestationCapsule` and
`verifyAttestation(value)`. The verifier checks exact keys, lowercase hashes,
file ordering, canonical ISO timestamps, canonical base64, included blob
membership, SHA-256 digests and the total included file size. Its digest hashes
stable JSON without the trailing newline, as the host does. A shared hash is
included when any corresponding file is included, exactly as in host v1;
classification cannot make identical bytes secret after publication. An
attestation proves internal integrity, not the author's access classification
or provenance. It is verify-only: capsule import/parsing and branch creation
reject attestations. Use `canonicalJson` to serialize a verified attestation;
`serializeCapsule`, `capsuleDigest` and `capsuleBytes` remain private-capsule APIs.
The obsolete `EvidenceCapsulePublication` export has been removed.

Freeze, import and fork writes each require fresh host approval. This package
performs no writes and grants no authorization. Checkpoint JSON is rejected
recursively when keys contain approval, grant, authoriz, consent or approved
(case-insensitive), including nested lineage/artifact/provenance metadata.
The sole exception is host v1 `analysis.review.approved`, which records
scientific review only. Branch descriptors contain only their identity,
checkpoint/source analysis IDs, status and timestamp; review metadata never
confers execution or write permission.

Replay is comparison only: `verifyReplay` and `createReplayReceipt` compare
host-supplied output hashes, sizes and environment fingerprints. They report
output, unexpected-output and environment differences separately; executor,
callback and other extra input fields are rejected. No replay API runs code.
I/O, persistence and per-action authorization belong to the caller.

The `test/portable-*.test.mjs` matrix covers host fixture parity, disclosure,
verify-only policy, corruption, shared blobs, actual 64 MiB boundaries, replay
comparison and approval rejection. `test/portable-fixtures.mjs` supplies only
test data. The small JSON fixtures under `test/fixtures/host-v1-*` were produced
from Drone host revision `943752b035115765b1a204e7b580add8eeda1bd0` using its
checkpoint hash, canonical JSON and attestation builder/verifier; expected
identities are stored separately from the implementation under test.
