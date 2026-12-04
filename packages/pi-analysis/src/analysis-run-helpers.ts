import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { AnalysisComputePlanInput, AnalysisIdentity } from "./analysis-contract.js";
import { DESEQ2_RESULT_COLUMNS, scanDeseq2Results } from "./bulk-results.js";

export const CORE_DE_COLUMNS = ["feature_id", "log2FoldChange", "pvalue", "padj"] as const;

export interface AnalysisRunInputs {
	readonly countMatrix: string;
	readonly sampleDesign: string;
}

export interface AnalysisRunContrast {
	readonly conditionColumn: string;
	readonly numerator: string;
	readonly denominator: string;
}

export interface ParsedAnalysisRunParams {
	readonly id: string;
	readonly question: string;
	readonly assay: string;
	readonly mode: "exploratory" | "inferential";
	readonly adapter: AnalysisIdentity;
	readonly spec: AnalysisComputePlanInput;
	readonly evidence: unknown;
	readonly inputs: AnalysisRunInputs;
	readonly contrast: AnalysisRunContrast;
	readonly runDir: string;
	readonly host?: string;
	readonly kernelSessionId?: string;
	readonly environment?: string;
}

export interface DifferentialResultsValidation {
	readonly passed: boolean;
	readonly path: string;
	readonly bytes?: number;
	readonly sha256?: string;
	readonly requiredColumns: readonly string[];
	readonly rows: number;
	readonly validRows: number;
	readonly errorCount: number;
	readonly errors: readonly string[];
	readonly naCounts: Readonly<Record<string, number>>;
	readonly summary?: {
		readonly significantRows: number;
		readonly upregulated: number;
		readonly downregulated: number;
	};
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error(`${label} must be an object`);
	return value as Record<string, unknown>;
}

export function readText(value: unknown, label: string, max = 256): string {
	const normalized = String(value ?? "")
		.normalize("NFKC")
		.replace(/\s+/g, " ")
		.trim();
	if (!normalized || normalized.length > max || normalized.includes("\u0000"))
		throw new Error(`${label} must be a non-empty bounded string`);
	return normalized;
}

function readOptionalText(value: unknown, label: string, max = 256): string | undefined {
	if (value === undefined) return undefined;
	return readText(value, label, max);
}

function parseAdapterIdentity(raw: unknown): AnalysisIdentity {
	if (raw === undefined) return { id: "bulk-rnaseq", version: "1.1.0" };
	if (typeof raw === "string") {
		const trimmed = readText(raw, "adapter", 128);
		const atIndex = trimmed.indexOf("@");
		if (atIndex === -1) return { id: trimmed, version: "1.1.0" };
		return {
			id: readText(trimmed.slice(0, atIndex), "adapter.id", 64),
			version: readText(trimmed.slice(atIndex + 1), "adapter.version", 64),
		};
	}
	const obj = asRecord(raw, "adapter");
	return {
		id: readText(obj.id, "adapter.id", 64),
		version: readText(obj.version, "adapter.version", 64),
	};
}

function parseInputs(raw: unknown): AnalysisRunInputs {
	const obj = asRecord(raw, "inputs");
	const countMatrix = readText(obj.countMatrix ?? obj["count-matrix"], "inputs.countMatrix", 1024);
	const sampleDesign = readText(obj.sampleDesign ?? obj["sample-design"], "inputs.sampleDesign", 1024);
	return { countMatrix, sampleDesign };
}

function parseContrast(raw: unknown): AnalysisRunContrast {
	const obj = asRecord(raw, "contrast");
	const conditionColumn =
		obj.conditionColumn === undefined
			? "condition"
			: readText(obj.conditionColumn, "contrast.conditionColumn", 128);
	if (!/^[A-Za-z._][A-Za-z0-9._-]{0,127}$/u.test(conditionColumn)) {
		throw new Error("contrast.conditionColumn must be a simple column identifier");
	}
	return {
		conditionColumn,
		numerator: readText(obj.numerator, "contrast.numerator", 128),
		denominator: readText(obj.denominator, "contrast.denominator", 128),
	};
}

export function parseAnalysisRunParams(raw: unknown): ParsedAnalysisRunParams {
	const params = asRecord(raw, "params");
	const mode = params.mode;
	if (mode !== "exploratory" && mode !== "inferential")
		throw new Error("mode must be exploratory or inferential");
	return {
		id: readText(params.id, "id", 128),
		question: readText(params.question, "question", 512),
		assay: params.assay === undefined ? "bulk-rnaseq" : readText(params.assay, "assay", 128),
		mode,
		adapter: parseAdapterIdentity(params.adapter),
		spec: asRecord(params.spec, "spec") as AnalysisComputePlanInput,
		evidence: params.evidence,
		inputs: parseInputs(params.inputs),
		contrast: parseContrast(params.contrast),
		runDir: readText(params.runDir, "runDir", 1024),
		host: readOptionalText(params.host, "host", 128),
		kernelSessionId: readOptionalText(params.kernelSessionId, "kernelSessionId", 128),
		environment: readOptionalText(params.environment, "environment", 512),
	};
}

function isWithin(target: string, root: string): boolean {
	return target === root || target.startsWith(`${root}${sep}`);
}

export async function resolveTrustedRunDir(
	cwd: string,
	rawRunDir: string,
): Promise<{ readonly trustedCwd: string; readonly trustedRunDir: string; readonly relativeRunDir: string }> {
	const trustedCwd = await realpath(cwd);
	const candidate = resolve(trustedCwd, rawRunDir);
	if (!isWithin(candidate, trustedCwd))
		throw new Error("runDir must stay within the trusted project directory");
	let probe = candidate;
	while (true) {
		try {
			const realProbe = await realpath(probe);
			if (!isWithin(realProbe, trustedCwd))
				throw new Error("runDir traverses a symlink outside the trusted project directory");
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(probe);
			if (parent === probe) throw new Error("Unable to resolve trusted ancestor for runDir");
			probe = parent;
		}
	}
	await mkdir(candidate, { recursive: true });
	const trustedRunDir = await realpath(candidate);
	if (!isWithin(trustedRunDir, trustedCwd))
		throw new Error("runDir resolved outside the trusted project directory");
	const relativeRunDir = relative(trustedCwd, trustedRunDir).split(sep).join("/") || ".";
	return { trustedCwd, trustedRunDir, relativeRunDir };
}

export async function assertTrustedInputPath(
	trustedCwd: string,
	rawPath: string,
	label: string,
): Promise<void> {
	if (rawPath.startsWith("~") || /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(rawPath) || /^file:/iu.test(rawPath)) {
		throw new Error(`${label} must be a local path within the trusted project directory`);
	}
	const candidate = resolve(trustedCwd, rawPath);
	if (!isWithin(candidate, trustedCwd)) {
		throw new Error(`${label} must stay within the trusted project directory`);
	}
	let probe = candidate;
	while (true) {
		try {
			const realProbe = await realpath(probe);
			if (!isWithin(realProbe, trustedCwd)) {
				throw new Error(`${label} traverses a symlink outside the trusted project directory`);
			}
			return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			const parent = dirname(probe);
			if (parent === probe) return;
			probe = parent;
		}
	}
}

export function buildBulkRnaseqScript(params: ParsedAnalysisRunParams, relativeRunDir: string): string {
	const outputPath = `${relativeRunDir}/differential-results.tsv`;
	return [
		"# Workflow: drone/deseq2-counts@1.0.0 (adapter: bulk-rnaseq@1.1.0)",
		"suppressPackageStartupMessages(library(DESeq2))",
		`count_path <- ${JSON.stringify(params.inputs.countMatrix)}`,
		`design_path <- ${JSON.stringify(params.inputs.sampleDesign)}`,
		`out_path <- ${JSON.stringify(outputPath)}`,
		`cond_col <- ${JSON.stringify(params.contrast.conditionColumn)}`,
		`num_level <- ${JSON.stringify(params.contrast.numerator)}`,
		`den_level <- ${JSON.stringify(params.contrast.denominator)}`,
		"counts <- as.matrix(read.delim(count_path, row.names = 1, check.names = FALSE))",
		"coldata <- read.delim(design_path, check.names = FALSE)",
		"coldata[[cond_col]] <- factor(coldata[[cond_col]])",
		'dds <- DESeqDataSetFromMatrix(countData = round(counts), colData = coldata, design = as.formula(paste0("~ `", cond_col, "`")))',
		"dds <- DESeq(dds)",
		"res <- results(dds, contrast = c(cond_col, num_level, den_level))",
		"out_df <- data.frame(feature_id = rownames(res), as.data.frame(res), check.names = FALSE)",
		"dir.create(dirname(out_path), recursive = TRUE, showWarnings = FALSE)",
		'write.table(out_df, file = out_path, sep = "\\t", quote = FALSE, row.names = FALSE, na = "NA")',
	].join("\n");
}

export async function validateDifferentialResults(
	trustedRunDir: string,
): Promise<DifferentialResultsValidation> {
	const targetPath = join(trustedRunDir, "differential-results.tsv");
	let realTarget: string;
	try {
		realTarget = await realpath(targetPath);
	} catch {
		return {
			passed: false,
			path: "differential-results.tsv",
			requiredColumns: [...DESEQ2_RESULT_COLUMNS],
			rows: 0,
			validRows: 0,
			errorCount: 1,
			errors: ["Required output differential-results.tsv was not produced in runDir"],
			naCounts: {},
		};
	}
	if (!isWithin(realTarget, trustedRunDir) || !(await stat(realTarget)).isFile()) {
		return {
			passed: false,
			path: "differential-results.tsv",
			requiredColumns: [...DESEQ2_RESULT_COLUMNS],
			rows: 0,
			validRows: 0,
			errorCount: 1,
			errors: ["differential-results.tsv must be a regular file inside runDir"],
			naCounts: {},
		};
	}
	const rawBytes = await readFile(realTarget);
	const text = rawBytes.toString("utf8");
	const rawLines = text.length === 0 ? [] : text.replace(/\r?\n$/, "").split(/\r?\n/);
	let significantRows = 0;
	let upregulated = 0;
	let downregulated = 0;
	const scan = await scanDeseq2Results(
		(async function* () {
			for (const line of rawLines) yield line;
		})(),
		({ values }) => {
			if (values.padj !== null && values.log2FoldChange !== null && values.padj < 0.05) {
				significantRows += 1;
				if (values.log2FoldChange > 0) upregulated += 1;
				if (values.log2FoldChange < 0) downregulated += 1;
			}
		},
	);
	const sha256 = createHash("sha256").update(rawBytes).digest("hex");
	return {
		passed: scan.errorCount === 0 && scan.rows > 0,
		path: "differential-results.tsv",
		bytes: rawBytes.byteLength,
		sha256,
		requiredColumns: [...DESEQ2_RESULT_COLUMNS],
		rows: scan.rows,
		validRows: scan.validRows,
		errorCount: scan.errorCount,
		errors: scan.errors,
		naCounts: scan.naCounts,
		...(scan.errorCount === 0 && scan.rows > 0
			? { summary: { significantRows, upregulated, downregulated } }
			: {}),
	};
}
