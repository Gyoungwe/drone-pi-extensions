# Changelog

## 1.1.2 (2026-12-08)

- Consolidated shared `node-runtime` path-safety and atomic-write helpers in domain validation and script exporter (T891, #159).

## 1.1.1

- Slimmed build artifacts and hardened script exporter and stateful REPL symlink escape guards (T841, #150).

## 1.0.1 (unreleased)

- Switched all tools to `namespace: { name: "domain.data-compute" }` and `exposure: "deferred"` (T768e / T774); plain Pi users enable `+tool_search` or pair with `drone-harness`.

## 1.0.0 (unreleased)

Breaking: the package is now a pure Pi extension (T737).

- Removed the plugin manifest, the managed Desktop runtime (`dist/runtime.mjs`), the legacy host
  loader (`./host`, `dist/host.mjs`), the `./native` export, the UI and the Plugin API dependency.
  The library is the `"."` export (`dist/lib.mjs`, types `src/lib.ts`): `DiscoveryService`, the
  domain algorithms and port types.
- Two entries: `dist/index.readonly.mjs` (`discovery_status`, `discovery_list_records`,
  `discovery_search_records`) and `dist/index.mjs` (all other tools).
- `discovery_bind_workspace` takes only `acknowledgeExistingData`; status and record tools take no
  `root`. Status `readiness` is `bound` / `needs-binding` / `select-session`.
- `discovery_record_inquiry` reaches pi-inquiry through the `pi-inquiry:record` topic.
- Kernel runs use the harness `compute_sandbox_run` tool through `ctx.executeTool()` when present,
  else the local Docker/Podman executor (configured by `pi-discovery.containerRuntime`,
  `pythonImage`, `rImage`). Run directories with commas, quotes or control characters are refused,
  since they would add fields to Docker's `--mount` value.
- Journal directory: `<project>/.pi/pi-discovery` (or `pi-discovery.dir` / `PI_DISCOVERY_DIR`); a
  0.x `runs/.drone-discovery` is read in place and moved by the first full-entry call. Execution
  receipts moved to `<agent dir>/pi-discovery/execution-receipts`.
- `test:sdk` (needed the Drone host writer) is removed; the real Pi CLI regression covers the
  installed package.
- Tool `details` carry `v: 1`; tools declare `annotations`, `namespace` and `exposure: "direct"`.
- Journal JSON writes use the shared node-runtime CAS writer (T748): no-follow temporary files and
  a parent-identity check. A write cancelled or failing readback after the commit now reports
  `EBINARYWRITEOUTCOMEUNKNOWN` instead of passing silently or failing without that code.
