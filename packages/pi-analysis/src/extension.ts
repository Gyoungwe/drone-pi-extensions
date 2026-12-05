import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { resolveTrustedDir, resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import { executeAnalysisRun } from "./analysis-run.js";
import {
	createAnalysisAdapterRegistry,
	type ReproducibilityBundleInput,
	writeReproducibilityBundle,
} from "./index.js";
import { ANALYSIS_DETAILS_VERSION, type PiAnalysisRegistrationOptions } from "./index.readonly.js";

/** Tools registered by the full (write/execution-delegating) Pi extension entry. */
export const ANALYSIS_RUN_TOOLS = ["analysis_run"] as const;

const analysisRunParameters = {
	type: "object",
	properties: {
		adapter: {
			oneOf: [
				{ type: "string", minLength: 1, maxLength: 128 },
				{
					type: "object",
					properties: { id: { type: "string" }, version: { type: "string" } },
					required: ["id", "version"],
				},
			],
		},
		id: { type: "string", minLength: 1, maxLength: 128 },
		question: { type: "string", minLength: 1, maxLength: 512 },
		assay: { type: "string", minLength: 1, maxLength: 128 },
		mode: { type: "string", enum: ["exploratory", "inferential"] },
		spec: { type: "object" },
		evidence: { type: "object" },
		inputs: {
			type: "object",
			properties: {
				countMatrix: { type: "string", minLength: 1, maxLength: 1024 },
				sampleDesign: { type: "string", minLength: 1, maxLength: 1024 },
			},
			required: ["countMatrix", "sampleDesign"],
		},
		contrast: {
			type: "object",
			properties: {
				conditionColumn: { type: "string", minLength: 1, maxLength: 128 },
				numerator: { type: "string", minLength: 1, maxLength: 128 },
				denominator: { type: "string", minLength: 1, maxLength: 128 },
			},
			required: ["numerator", "denominator"],
		},
		runDir: { type: "string", minLength: 1, maxLength: 1024 },
		host: { type: "string", minLength: 1, maxLength: 128 },
		kernelSessionId: { type: "string", minLength: 1, maxLength: 128 },
		environment: { type: "string", minLength: 1, maxLength: 512 },
	},
	required: ["id", "question", "assay", "mode", "spec", "evidence", "inputs", "contrast", "runDir"],
};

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
			"Run a readiness-gated analysis adapter (bulk-rnaseq@1.1.0) through pi-discovery logical kernels, validate required outputs, and capture evidence manifests/capsules.",
		annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
		namespace: {
			name: "domain.single-cell-omics",
			description:
				"Single-cell and transcriptomics analysis execution via discovery kernels and evidence capture.",
		},
		exposure: "deferred",
		parameters: analysisRunParameters,
		async execute(_id, params, signal, _update, ctx) {
			return result(await executeAnalysisRun(pi, registry, params, signal, ctx));
		},
	};
	pi.registerTool(tool);
}

async function assertNoSymlinkSegments(trustedRoot: string, relPath: string): Promise<void> {
	let cursor = trustedRoot;
	for (const segment of relPath.replaceAll("\\", "/").split("/").filter(Boolean)) {
		cursor = join(cursor, segment);
		try {
			if ((await lstat(cursor)).isSymbolicLink()) {
				throw new Error(`Artifact path traverses symlink inside results directory: ${relPath}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			break;
		}
	}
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
		await assertNoSymlinkSegments(root, rel);
		const trustedPath = await resolveTrustedPath(root, relPath, "artifact", "results directory");
		const realArtifact = await realpath(trustedPath);
		const realRel = relative(root, realArtifact);
		if (!realRel || realRel.startsWith("..") || isAbsolute(realRel)) {
			throw new Error(`Artifact path escapes results directory: ${relPath}`);
		}
		const digest = createHash("sha256")
			.update(await readFile(realArtifact))
			.digest("hex");
		extraArtifactDigests[realRel.replaceAll("\\", "/")] = digest;
	}
	const bundle = await writeReproducibilityBundle(
		{ ...input, extraArtifactDigests },
		{
			write: async (relPath, content) => {
				await assertNoSymlinkSegments(root, relPath);
				const target = await resolveTrustedPath(root, relPath, "bundleFile", "results directory");
				await writeFileAtomic(target, content, { mkdir: true });
				await resolveTrustedDir(root, dirname(target), "bundleDir", "results directory");
			},
		},
	);
	for (const [relPath, expectedContent] of Object.entries(bundle.files)) {
		const target = await resolveTrustedPath(root, relPath, "bundleFile", "results directory");
		const persisted = await readFile(target, "utf8");
		const actualHash = createHash("sha256").update(persisted, "utf8").digest("hex");
		const expectedHash = createHash("sha256").update(expectedContent, "utf8").digest("hex");
		if (actualHash !== expectedHash) {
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
