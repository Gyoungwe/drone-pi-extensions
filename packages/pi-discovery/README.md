# `@gyoungwe/pi-discovery`

**0.2.1 is an unpublished candidate.** The latest release is 0.2.0. 0.2.1 is rebuilt against `@gyoungwe/plugin-api` 3.0.0 (按 plugin-api 3.0.0 重新构建，无功能变化); there are no functional changes.

The package includes a standard Pi native entry, an optional Drone runtime and an optional Desktop panel. The package bundles the workspace's verified Plugin API GitHub Release.

The package owns discovery algorithms, kernel-session orchestration, critic/multipath/exploration/evaluation state and journal projections. `discoveryHostLoader.create(input)` remains the legacy composition entry and requires explicit host services. Its zero-argument loader fails closed. The new `desktopRuntime` owns a canonical-workspace pool; UI actions and native projections use the same owner and domain service.

## Native tools

- `discovery_status`: existing journal counts and binding/ownership readiness.
- `discovery_list_records` / `discovery_search_records`: read up to 32 records from a journal.
- `discovery_bind_workspace`: bind the selected state root to the actual workspace and acquire an exclusive writer lease. In the default Node adapter, pass `root: "native-state"`; existing journals require `acknowledgeExistingData: true`.
- `discovery_record_inquiry`: record a question and attempt through the versioned optional `inquiry.runtime@1` provider. The provider must be independently installed and bound to the actual workspace. Its ledger project ID is domain data, never session or filesystem authority; records remain plugin-asserted/imported. Every provider write has its own actual caller authorization. Standard Pi CLI cross-package service transport is still unavailable and remains unfinished.
- `discovery_create_plan`: persist an exploration plan without executing code or certifying its findings.
- `discovery_execution_environment` / `discovery_execution_receipt`: inspect only configured cached language images or the current creator's own receipt.
- `discovery_list_kernels` / `discovery_create_kernel`: inspect or persist creator-owned **logical** kernels and execution budgets; creation starts no container.
- `discovery_execute_kernel` / `discovery_close_kernel`: run with exact configured cached image and per-code approval, or cancel/close only this actual SDK creator's kernel after owned cleanup.
- `discovery_cancel_execution` / `discovery_reconcile_executions`: cancel an own accepted request, or use a fresh legitimate caller to CAS-persist verified receipt/observed closure states.

Default native state remains `<current session cwd>/runs/.drone-discovery`. Read tools create no directories and may inspect unbound existing journals. They reject symlinks, malformed JSON and journals above 1 MiB. An explicit Node adapter may use an already-selected Desktop state root; an existing binding must match the actual native canonical workspace. Native tools do not infer a HOME/application directory.

Native writes use snapshot hashes, compare-and-swap, a same-directory atomic temporary file, write-back verification and the reservation helper from the internal `packages/node-runtime` (inlined at build time). This is a local Node storage adapter, not backend `JsonStore`. A cleanup error retains writer ownership for explicit recovery. The official `session_shutdown` hook drains accepted calls before disposing domain state and releasing leases. Raw `AgentSession.dispose()` alone does not emit that hook; SDK embedders must run the public extension shutdown lifecycle, as the Drone session engine does.

## Desktop runtime and panel

Enablement requests separate state/file directory grants from the installed manifest. The panel receives only its real bound runtime client; no direct IPC or backend import is used. It lists approved state roots, shows existing-data acknowledgement, binds one root to the selected live workspace, saves exploration plans and reads them back. Disable/removal unmounts the panel; native ownership and full runtime disable are tested separately.

To preserve old Desktop journals, explicitly select the existing project-hashed discovery directory itself. Binding writes only `workspace-binding.json`, never rewrites existing journals, and preserves a unique existing plan project ID. Mixed/conflicting legacy project IDs reject adoption. Empty roots use the existing `discovery-<canonical-workspace-sha256-first-32>` identity. A root already bound to another workspace cannot be rebound.

Managed journals use real host `JsonStore` CAS ports. Native and managed writers share one local-user `state-writers` lease protocol. The remaining legacy backend writer also holds that lease during actual writes and rejects stale snapshots before replacing journals. Cleanup failure is never reported as successful release.

The kernel panel and native tools use the same canonical-workspace domain owner. Native default execution consumes the same public Node runner as the Desktop capability, with real `ctx.ui.confirm` approval; headless code execution fails closed. `permissions.subprocess: ["container"]` only requests this bounded capability, never a shell or image pull. A daemon with no configured cached image permits logical records but cannot execute code. Kernel budgets and exact image selection remain visible. Cancel only narrows the current actual call, waits for owned cleanup, and never borrows later state-write authority. A fresh caller reconciles the private host receipt; activation restart or an unverifiable/missing accepted receipt never silently replays execution. Cleanup failure stays explicit and retains writer ownership.

The execution wiring is a candidate under actual SDK/worker and explicitly synthetic engine acceptance; real cached-image execution and formal installer GUI are still pending. Critic, multipath, evaluation and export ports are still unavailable in the **new** runtime. The existing legacy host service retains its prior capabilities until the complete replacement is verified. This candidate does not claim full P5 or formal macOS GUI acceptance.

## Checks

`npm run check` verifies generated hashes, types, domain behavior, native tool registration, real temporary filesystem round trips, corruption/symlink bounds, mixed project rejection and clean install. Run the [workspace setup](../../README.md#开发门槛) first. The smoke's in-memory legacy host services provide fixture evidence.

Host `packed-discovery-owner-sdk.test.ts` clean-installs the same tarball, builds its real UI with the production builder, mounts it through the production registry/entry host, executes actual UI actions and actual managed SDK tool dispatch, and checks another Node process running a real SDK against the same root. It also checks real legacy writer competition, preservation and stale-reader rejection. Offline faux providers supply deterministic tool calls; these are real SDK dispatches without remote inference.

`discovery-native-readback-sdk.test.ts` creates real journals through the production installed legacy writer and reads them from the same tarball in native sessions. `scripts/check-sdk-sessions.mjs` repeats readback in clean locked Pi 1.1.0/latest installations. These are separate from Docker/Podman and formal installer GUI acceptance.

Host `packed-discovery-execution-sdk.test.ts` uses the production Desktop source scanner/factory and the same installed tar with two actual SDK sessions. It checks missing images without side effects, creator-only resource close, fresh-caller persistence, kernel-local timeout/close during approval (late approval accepts nothing), accepted cancellation waiting for real synthetic-engine cleanup, and same-application disable/re-enable after deletion of an accepted receipt. Its deterministic synthetic engine is **not** Docker evidence. The installed kernel panel is also built and mounted through the production builder, renderer caller and registry: real create/run/close clicks share their creator's actual SDK owner. `packed-discovery-standalone-execution-sdk.test.mjs` checks the standard Pi entry, actual SDK UI confirmation, the shared Node runner, native atomic receipt and closed-journal readback. Both execution tests use an explicitly synthetic engine; real cached-image execution and formal installer GUI remain pending.

The managed optional Inquiry integration is exercised with real installed Discovery/Inquiry packages, two actual SDK sessions and the installed Inquiry panel by `packed-discovery-inquiry-sdk.test.ts`. Removing the synthetic installed provider and rescanning makes later delivery fail without changing its original database. Closing the UI alone does not disable its native package. Automatic compute/task/rerun projection and full package disable acceptance remain unfinished.
