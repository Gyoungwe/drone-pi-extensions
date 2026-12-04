# @gyoungwe/pi-analysis

Portable, evidence-gated analysis adapter discovery and scientific readiness checks for Pi.

**1.0.1** (released alongside `Drone v0.35.0`, tag [`pi-analysis-v1.0.1`](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-analysis-v1.0.1)) is a pure Pi extension: no plugin manifest, host loader or Plugin API dependency. See [CHANGELOG](CHANGELOG.md).

The package splits into two `pi.extensions` entries:

- **Full entry (`dist/extension.mjs`)**: registers `analysis_run`, which evaluates readiness gates, delegates execution of supported adapters (starting with `bulk-rnaseq@1.1.0` / `drone/deseq2-counts@1.0.0`) to `@gyoungwe/pi-discovery`'s `discovery_execute_kernel`, validates required outputs, and captures evidence via `@gyoungwe/pi-evidence` (never invoking analysis scripts directly via `child_process`).
- **Read-only boundary sub-entry (`dist/index.readonly.mjs`)**: registers `analysis_list_adapters`, `analysis_assess_readiness`, and `analysis_prepare_evidence`. It imports zero filesystem write or process APIs and never executes a workflow, writes files, authorizes, persists, or delivers.

## Install and configure in plain Pi

Packages in this repository are distributed as GitHub Release tarballs (not on the public npm registry). Peer dependency: `@earendil-works/pi-coding-agent` `>=1.1.0 <2.0.0` (Pi `1.7.0+` recommended).

```sh
gh release download pi-analysis-v1.0.1 -R Gyoungwe/drone-pi-extensions --pattern 'gyoungwe-pi-analysis-1.0.1.tgz'
pi install ./gyoungwe-pi-analysis-1.0.1.tgz
```

Or download `gyoungwe-pi-analysis-1.0.1.tgz` from the [GitHub Release](https://github.com/Gyoungwe/drone-pi-extensions/releases/tag/pi-analysis-v1.0.1) and run `pi install /path/to/gyoungwe-pi-analysis-1.0.1.tgz`. Drone `v0.35.0` bundles this release automatically.

Nothing to configure: the package reads no settings or environment variables and keeps no data
directory. It needs no Drone host.

## Entries

| Entry | What it is |
|---|---|
| `dist/extension.mjs` | Full `pi.extensions` entry. Registers `analysis_run` (readiness-gated execution delegated to `@gyoungwe/pi-discovery`'s `discovery_execute_kernel`, required-output validation, and evidence capture via `@gyoungwe/pi-evidence`). Never runs analysis scripts through direct `child_process`. |
| `dist/index.readonly.mjs` | Read-only `pi.extensions` entry (zero filesystem write or process imports). Registers the three read-only tools below. A Drone bot child session selects it with the package resource filter `"extensions": ["dist/index.readonly.mjs"]`. |
| `dist/index.mjs` (package `"."` export, types `dist/index.d.ts`) | Library: `createAnalysisAdapterRegistry`, the adapters, `AnalysisAdapterRegistry`, the analysis contract types, `createAnalysisContext`, `analysisAdapterSnapshotSha256`, the bulk scientific-plan and numerical-comparator API. Registers no tools. Replaces 0.x `./host`. |

## Tools

All tools set `namespace: { name: "domain.single-cell-omics" }` and `exposure: "deferred"`. The three read-only tools set `annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false }`; `analysis_run` sets `annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }`. In plain Pi enable `tool_search` (`"defaultTools": ["+tool_search"]` or `--tools +tool_search`), or pair with `drone-harness` to activate the domain automatically.

## Contract for Drone and other consumers

- **Tool results (`details`, `v: 1`).** Every result's `details` is an object whose first key is
  `v: 1`; the text content is the same object as JSON.
  - `analysis_run`: `{ v, status: "completed" | "blocked" | "failed", adapter, method, workflow?, runDir?, outputs?, validation?, methodology?, execution?, evidence?, reason?, assessment? }`. First adapter supported: `bulk-rnaseq@1.1.0` (`drone/deseq2-counts@1.0.0`).
  - `analysis_list_adapters`: `{ v, adapters: [{ identity, contract, adapterSnapshotSha256 }] }`.
  - `analysis_assess_readiness`: `{ v, status: "ready" | "blocked", adapter, method,
    requiredOutputs, assessment, adapterSnapshotSha256, execution: "host-required" }`.
  - `analysis_prepare_evidence`: `{ v, ...AnalysisEvidencePlan }` (`format:
    "drone-analysis-evidence-plan"`, `version: 1`); `evidence_validate_analysis_plan` of
    `@gyoungwe/pi-evidence` accepts it as is.
  - Invalid input throws, so Pi returns the tool result with `isError: true`.
- **Events.** The full entry (`dist/extension.mjs`) emits `pi-evidence:capture/v1` as a fallback if
  `evidence_capture` is not callable through `ctx.executeTool`. The read-only entry emits and
  subscribes to no `pi.events` topic.
- **Library.** The `"."` export is the API the Drone host uses to build plans, validate
  artifacts and compare numerical results. `adapterSnapshotSha256` values are unchanged from 0.x.

The first adapters cover bulk RNA-seq/DESeq2 and de novo assembly. A blocked readiness result is a real gate; it is never promoted to execution success by this package.

The bulk adapter's standard DESeq2 path requires a scientific plan frozen in the authorized analysis plan. It binds raw count-file hashes, explicit sample-to-matrix columns, biological units, categorical additive design, contrast, filtering, alpha and a separate log2 fold-change threshold. Technical lanes must be aggregated before this method; repeated/paired units and unsupported formulas require another explicit method. The fixed-dispersion diagnostic path remains exploratory and cannot substitute for a replicated standard analysis.

Callers provide `AnalysisArtifactReader` for full, checksummed UTF-8 files. `validateArtifacts` checks the complete fixed `feature_id/baseMean/log2FoldChange/lfcSE/stat/pvalue/padj` result schema, numeric ranges, unique feature identifiers and versioned NA semantics. Reviewer text remains bounded and carries `textCoverage`; complete validation is a separate receipt. Standard delivery also compares an observed execution receipt with the frozen design and recomputes row, NA and thresholded result counts. Missing or mismatched evidence prevents delivery even if a model approves.

The method's numerical comparator is frozen with the scientific plan before execution. It compares feature keys, NA positions, declared numerical tolerances, significance membership and direction. Numerical equivalence remains separate from byte equality, environment equality and scientific review. Counts-only `drone/deseq2-counts@1.0.0` may explicitly state that reference/annotation use is not applicable; this limits interpretation to the supplied feature identifiers and does not establish upstream alignment or annotation correctness.

Assembly BUSCO evidence records tool/lineage versions, exact complete/single/duplicated/fragmented/missing counts and their one-decimal percentages. Complete includes duplicated: `C=S+D`, while `C+F+M=total`. Missing identity, inconsistent counts or percentages fail the QC gate.

`npm run check` runs the typecheck, deterministic build, tests and a clean tarball install that
loads the package through Pi's resource loader. `npm run smoke:pi-cli-extensions` at the
repository root installs it with the real Pi CLI and calls `analysis_list_adapters`.
