import { readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import {
	assertNoSymlinkSegments,
	resolveTrustedDir,
	resolveTrustedPath,
} from "@gyoungwe/node-runtime/path-safety";
import { Type } from "@gyoungwe/node-runtime/schema";
import { executeAnalysisRun } from "./analysis-run.js";
import {
	createAnalysisAdapterRegistry,
	type ReproducibilityBundleInput,
	writeReproducibilityBundle,
} from "./index.js";
import { ANALYSIS_DETAILS_VERSION, type PiAnalysisRegistrationOptions } from "./index.readonly.js";

/** Tools registered by the full (write/execution-delegating) Pi extension entry. */
export const ANALYSIS_RUN_TOOLS = ["analysis_run"] as const;

const adapterIdentitySchema = Type.Object(
	{
		id: Type.String({ minLength: 1, maxLength: 64, description: "Adapter identifier, e.g. bulk-rnaseq" }),
		version: Type.String({ minLength: 1, maxLength: 64, description: "Adapter semver version, e.g. 1.1.0" }),
	},
	{ additionalProperties: false },
);

const analysisSpecSchema = Type.Object(
	{
		workflow: Type.Optional(
			Type.Union(
				[
					Type.String({ description: "Workflow identifier or pipeline name" }),
					Type.Record(Type.String(), Type.Unknown(), {
						description: "Structured workflow descriptor (e.g. { id/name, version })",
					}),
				],
				{ description: "Workflow identifier string or structured workflow object" },
			),
		),
		profile: Type.Optional(
			Type.String({ description: "Execution profile (e.g. docker, singularity, conda)" }),
		),
		samplesheet: Type.Optional(Type.String({ description: "Path to samplesheet or design metadata table" })),
		genome: Type.Optional(Type.String({ description: "Reference genome identifier" })),
		outdir: Type.Optional(Type.String({ description: "Optional workflow output directory" })),
		designFormula: Type.Optional(
			Type.String({ description: "Statistical design formula, e.g. ~ condition" }),
		),
		outputs: Type.Optional(
			Type.Array(
				Type.Union([Type.String(), Type.Object({ path: Type.String() }, { additionalProperties: true })]),
				{ description: "Expected output artifact paths" },
			),
		),
		dataDesign: Type.Optional(
			Type.Object(
				{
					rows: Type.Optional(
						Type.Array(Type.Record(Type.String(), Type.Unknown()), {
							description: "Sample-level design rows with group and biological unit columns",
						}),
					),
					sampleSheet: Type.Optional(
						Type.Object({ idColumn: Type.String() }, { additionalProperties: true }),
					),
					analysisPlan: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
					dataset: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
				},
				{ additionalProperties: true, description: "Structured sample design and frozen analysis plan" },
			),
		),
		options: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), {
				description: "Additional adapter-specific workflow options",
			}),
		),
	},
	{
		additionalProperties: true,
		description: "Compute/workflow specification passed to the analysis adapter.",
	},
);

const analysisEvidenceSchema = Type.Object(
	{
		method: Type.Optional(
			Type.Object(
				{
					id: Type.String({ minLength: 1, description: "Statistical method ID, e.g. DESeq2" }),
					version: Type.String({ minLength: 1, description: "Statistical method version" }),
				},
				{ additionalProperties: true, description: "Statistical method identity" },
			),
		),
		groupColumn: Type.Optional(
			Type.String({ description: "Design table column defining experimental groups" }),
		),
		biologicalUnitColumn: Type.Optional(
			Type.String({ description: "Design table column defining independent biological units" }),
		),
		contrastResolved: Type.Optional(
			Type.Boolean({ description: "Whether numerator vs denominator contrast is explicitly resolved" }),
		),
		referenceResolved: Type.Optional(
			Type.Boolean({ description: "Whether reference genome/annotation version is resolved" }),
		),
		replicatesPerGroup: Type.Optional(
			Type.Record(Type.String(), Type.Number(), {
				description: "Count of independent biological replicates per group",
			}),
		),
		scientificPlan: Type.Optional(
			Type.Record(Type.String(), Type.Unknown(), {
				description: "Frozen scientific method plan verified against spec.dataDesign.analysisPlan.methodPlan",
			}),
		),
	},
	{
		additionalProperties: true,
		description: "Readiness evidence payload checked against adapter scientific gates before execution.",
	},
);

export const analysisRunParameters = Type.Object(
	{
		adapter: Type.Optional(
			Type.Union([
				Type.String({
					minLength: 1,
					maxLength: 128,
					description: "Adapter string such as bulk-rnaseq@1.1.0",
				}),
				adapterIdentitySchema,
			]),
		),
		id: Type.String({ minLength: 1, maxLength: 128, description: "Unique analysis run identifier" }),
		question: Type.String({ minLength: 1, maxLength: 512, description: "Scientific question being tested" }),
		assay: Type.String({ minLength: 1, maxLength: 128, description: "Assay type, e.g. bulk-rnaseq" }),
		mode: Type.Union([Type.Literal("exploratory"), Type.Literal("inferential")], {
			description: "Analysis mode: exploratory or inferential",
		}),
		spec: analysisSpecSchema,
		evidence: analysisEvidenceSchema,
		inputs: Type.Object(
			{
				countMatrix: Type.String({ minLength: 1, maxLength: 1024, description: "Path to count matrix file" }),
				sampleDesign: Type.String({
					minLength: 1,
					maxLength: 1024,
					description: "Path to sample design table",
				}),
			},
			{ additionalProperties: true, description: "Workspace-relative input dataset paths" },
		),
		contrast: Type.Object(
			{
				conditionColumn: Type.Optional(
					Type.String({ minLength: 1, maxLength: 128, description: "Condition column name in sampleDesign" }),
				),
				numerator: Type.String({
					minLength: 1,
					maxLength: 128,
					description: "Treatment/numerator group level",
				}),
				denominator: Type.String({
					minLength: 1,
					maxLength: 128,
					description: "Control/denominator reference level",
				}),
			},
			{ additionalProperties: true, description: "Differential contrast specification" },
		),
		runDir: Type.String({
			minLength: 1,
			maxLength: 1024,
			description: "Workspace-relative output directory for this analysis run",
		}),
		host: Type.Optional(
			Type.String({ minLength: 1, maxLength: 128, description: "Optional compute host alias" }),
		),
		kernelSessionId: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 128,
				description: "Optional existing logical kernel session ID",
			}),
		),
		environment: Type.Optional(
			Type.String({ minLength: 1, maxLength: 512, description: "Optional runtime environment fingerprint" }),
		),
		frozenPlanPath: Type.Optional(
			Type.String({
				minLength: 1,
				maxLength: 1024,
				description: "Optional workspace-relative path to a frozen analysis-plan.json",
			}),
		),
		planSha256: Type.Optional(
			Type.String({
				minLength: 64,
				maxLength: 64,
				description: "Optional expected SHA-256 digest of the frozen analysis plan",
			}),
		),
		hypothesisId: Type.Optional(
			Type.String({ minLength: 1, maxLength: 128, description: "Optional hypothesis identifier" }),
		),
	},
	{ additionalProperties: true },
);

function result(details: Record<string, unknown>) {
	const versioned = { v: ANALYSIS_DETAILS_VERSION, ...details };
	return {
		content: [{ type: "text" as const, text: JSON.stringify(versioned, null, 2) }],
		details: versioned,
	};
}

export function registerPiAnalysisRun(pi: ExtensionAPI, options: PiAnalysisRegistrationOptions = {}): void {
	const registry = options.registry ?? createAnalysisAdapterRegistry();
	const tool: ToolDefinition = {
		name: "analysis_run",
		label: "Analysis · run",
		description:
			"Run a readiness-gated analysis adapter (bulk-rnaseq@1.1.0) through pi-discovery logical kernels, validate required outputs, and capture evidence manifests/capsules.（运行差异表达与转录组分析）",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		namespace: {
			name: "domain.single-cell-omics",
			description:
				"Single-cell and transcriptomics analysis execution via discovery kernels and evidence capture (差异表达/转录组/单细胞分析).",
			aliases: ["omics", "rnaseq"],
		},
		exposure: "deferred",
		parameters: analysisRunParameters,
		async execute(_id, params, signal, _update, ctx) {
			return result(await executeAnalysisRun(pi, registry, params, signal, ctx));
		},
	};
	pi.registerTool(tool);
}

/** Atomically write `<resultsDir>/reproducibility/*` with symlink isolation and read-back SHA-256 verification. */
export async function generateReproducibilityBundle(
	input: ReproducibilityBundleInput & {
		readonly resultsDir: string;
		readonly artifactRelativePaths?: readonly string[];
	},
) {
	const root = await realpath(resolve(input.resultsDir));
	const extraArtifactDigests: Record<string, string> = { ...(input.extraArtifactDigests ?? {}) };
	for (const relPath of input.artifactRelativePaths ?? []) {
		const candidate = resolve(root, relPath);
		const rel = relative(root, candidate);
		if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
			throw new Error(`Artifact path escapes results directory: ${relPath}`);
		}
		await assertNoSymlinkSegments(root, rel.replaceAll("\\", "/"), "artifact");
		const trustedPath = await resolveTrustedPath(root, relPath, "artifact", "results directory");
		const realArtifact = await realpath(trustedPath);
		const realRel = relative(root, realArtifact);
		if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
			throw new Error(`Artifact path escapes results directory: ${relPath}`);
		}
		extraArtifactDigests[realRel.replaceAll("\\", "/")] = sha256Hex(await readFile(realArtifact));
	}
	const bundle = await writeReproducibilityBundle(
		{ ...input, extraArtifactDigests },
		{
			write: async (relPath, content) => {
				await assertNoSymlinkSegments(root, relPath.replaceAll("\\", "/"), "bundleFile");
				const target = await resolveTrustedPath(root, relPath, "bundleFile", "results directory");
				await writeFileAtomic(target, content, { mkdir: true });
				await resolveTrustedDir(root, dirname(target), "bundleDir", "results directory");
			},
		},
	);
	for (const [relPath, expectedContent] of Object.entries(bundle.files)) {
		const target = await resolveTrustedPath(root, relPath, "bundleFile", "results directory");
		if (sha256Hex(await readFile(target, "utf8")) !== sha256Hex(expectedContent)) {
			throw new Error(`Reproducibility bundle read-back verification failed for ${relPath}`);
		}
	}
	return {
		bundleDir: resolve(root, "reproducibility"),
		files: {
			commandsSh: resolve(root, "reproducibility/commands.sh"),
			environmentLockJson: resolve(root, "reproducibility/environment.lock.json"),
			ncbiSraMetadataTsv: resolve(root, "reproducibility/ncbi_sra_metadata.tsv"),
			availabilityStatementMd: resolve(root, "reproducibility/data_code_availability.md"),
			checksumsSha256: resolve(root, "reproducibility/checksums.sha256"),
		},
		checksums: bundle.checksums,
	};
}

export default registerPiAnalysisRun;
