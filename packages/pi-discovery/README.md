# @gyoungwe/pi-discovery

Discovery journals, ranked exploration plans and creator-owned logical kernels for sandboxed
Python/R runs, as a Pi extension.

**1.0.1** (released alongside `Drone v0.35.0`, tag [`pi-discovery-v1.0.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-discovery-v1.0.1)) is a pure Pi extension: no plugin manifest, Desktop runtime, host loader, UI or Plugin API dependency. See [CHANGELOG](CHANGELOG.md).

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.1.0 <2.0.0` (Pi `1.7.0+` recommended).

```sh
gh release download pi-discovery-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-discovery-1.0.1.tgz'
pi install ./gyoungwe-pi-discovery-1.0.1.tgz
```

Or download `gyoungwe-pi-discovery-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-discovery-v1.0.1) and run `pi install /path/to/gyoungwe-pi-discovery-1.0.1.tgz`. Drone `v0.35.0` bundles this release automatically.

| Setting (`pi-discovery.*`) | Environment | Default |
|---|---|---|
| `dir`: journal directory (must exist) | `PI_DISCOVERY_DIR` | `<project>/.pi/pi-discovery` |
| `containerRuntime`: `docker` or `podman` | `PI_DISCOVERY_CONTAINER_RUNTIME` | Docker, then Podman |
| `pythonImage`, `rImage`: language images (must already be cached) | `PI_DISCOVERY_PYTHON_IMAGE`, `PI_DISCOVERY_R_IMAGE` | node-runtime defaults |

Reads never create directories. Binding and migration write project data, so they need a trusted
project; code runs and cancellations need an interactive `ctx.ui.confirm`.

**Migration from 0.x.** 0.x kept journals in `<project>/runs/.drone-discovery`. 1.0 reads that
directory in place; the first call of a full-entry tool asks once and moves it to
`.pi/pi-discovery` with one rename. Journals and `workspace-binding.json` keep their bytes.
Execution receipts now live in `<agent dir>/pi-discovery/execution-receipts`; 0.x receipts were
signed with a per-process key and were never verifiable after a restart, so none are carried over.

## Entries

| Entry | What it is |
|---|---|
| `dist/index.readonly.mjs` | Read-only entry: `discovery_status`, `discovery_list_records`, `discovery_search_records`. Imports no write or process API (checked by `build:check`). |
| `dist/index.mjs` | Full entry: every other tool. |
| `dist/lib.mjs` (package `"."`, types `src/lib.ts`) | Library: `DiscoveryService`, the domain algorithms (exploration ranking, critic, evaluation, kernel) and port types. Registers nothing. |

## Tools

All tools are `exposure: "deferred"` in namespace `domain.data-compute` (in plain Pi enable
`tool_search` with `"defaultTools": ["+tool_search"]` or `--tools +tool_search`, or pair with
`drone-harness`). Only the three read-only-entry
tools set `readOnlyHint: true`. `discovery_list_kernels`, `discovery_execution_receipt` and
`discovery_execution_environment` do not write but live in the full entry, because kernel
ownership and receipt keys exist only in that entry's process memory and the environment probe
runs the container CLI; they are therefore not `readOnlyHint`.

| Tool | Purpose |
|---|---|
| `discovery_bind_workspace` | bind the journal directory (`acknowledgeExistingData`) and take the writer lease |
| `discovery_create_plan` | save a ranked exploration plan |
| `discovery_record_inquiry` | record a question and attempt in pi-inquiry |
| `discovery_list_kernels`, `discovery_create_kernel`, `discovery_execute_kernel`, `discovery_close_kernel`, `discovery_reconcile_executions` | logical kernels of the calling session |
| `discovery_execution_environment`, `discovery_execution_receipt`, `discovery_cancel_execution` (destructive) | execution environment and receipts |

## Contract for Drone and other consumers

**Tool results.** `details` is `{ v: 1, ...result }`; the text content is the same JSON.
`discovery_status` returns `{ v, scope, readOnly, status, readiness, roots, journals }`;
`discovery_execution_environment` returns `{ v, kind, images, networkDisabled, writesOnlyToRunDirectory, remote? }`.

**Events.** Discovery emits `pi-inquiry:record` v1 (contract in the pi-inquiry README) for
`discovery_record_inquiry`; Inquiry asks for approval in its own session context. Nobody answering means pi-inquiry
is not loaded, and the tool fails with that message. It subscribes to no topic.

**Remote execution.** When `ctx.tools` contains `compute_sandbox_run` (Drone's harness registers
it), approved kernel runs go through `ctx.executeTool("compute_sandbox_run", { v: 1, requestId,
language, code, runDirectory, image, timeoutMs, maxOutputBytes, dataClassification })`, which
returns details `{ v: 1, exitCode, outputs: [{ text, contentKind, classification }], durationMs,
producedBytes }`. Receipts are still kept locally. Without the tool, runs use the local container
engine with network disabled, the exact cached image and no image pull.

**Library.** The `"."` export listed under Entries.

## Verification

`npm run check` runs the typecheck, build check, the node/vitest tests (including legacy-journal
migration, the Inquiry topic and a scripted `compute_sandbox_run`) and a clean tarball install that
loads both entries through Pi's resource loader and type-checks a TypeScript consumer.
`npm run smoke:pi-cli-extensions` at the repository root calls the read tools through the real Pi
CLI. Local container execution is covered only with synthetic engines; no real Docker/Podman run
is part of the checks.
