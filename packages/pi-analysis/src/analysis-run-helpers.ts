import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { asRecord as asRecordImpl, readText as readTextImpl } from "@gyoungwe/node-runtime/json-guard";
import { isWithin, resolveTrustedDir, resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import type {
	AnalysisComputePlanInput,
	AnalysisIdentity,
	AnalysisScientificPlan,
} from "./analysis-contract.js";
import { DESEQ2_RESULT_COLUMNS, scanDeseq2Results } from "./bulk-results.js";
import { DESIGN_COLUMN_PATTERN } from "./bulk-scientific-plan.js";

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
	readonly frozenPlanPath?: string;
	readonly planSha256?: string;
	readonly hypothesisId?: string;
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
	return asRecordImpl(value, label);
}

export function readText(value: unknown, label: string, max = 256): string {
	return readTextImpl(value, label, max);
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
	if (!DESIGN_COLUMN_PATTERN.test(conditionColumn)) {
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
		frozenPlanPath: readOptionalText(params.frozenPlanPath, "frozenPlanPath", 1024),
		planSha256: readOptionalText(params.planSha256, "planSha256", 64),
		hypothesisId: readOptionalText(params.hypothesisId, "hypothesisId", 128),
	};
}

export async function resolveTrustedRunDir(
	cwd: string,
	rawRunDir: string,
): Promise<{ readonly trustedCwd: string; readonly trustedRunDir: string; readonly relativeRunDir: string }> {
	const trustedCwd = await realpath(cwd);
	const candidate = await resolveTrustedPath(trustedCwd, rawRunDir, "runDir", "trusted project directory");
	await mkdir(candidate, { recursive: true });
	const trustedRunDir = await resolveTrustedDir(trustedCwd, candidate, "runDir", "trusted project directory");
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
	await resolveTrustedPath(trustedCwd, rawPath, label, "trusted project directory");
}

function parseSafeDesignFormula(formula: string): string[] {
	const trimmed = formula.trim();
	if (!trimmed.startsWith("~")) throw new Error("Scientific design formula must start with '~'");
	const body = trimmed.slice(1).trim();
	if (!body) throw new Error("Scientific design formula must declare at least one column");
	const rawTerms = body.split("+").map((part) => part.trim());
	if (rawTerms.some((term) => !term)) {
		throw new Error("Scientific design formula contains an empty term");
	}
	for (const term of rawTerms) {
		if (!DESIGN_COLUMN_PATTERN.test(term)) {
			throw new Error(`Scientific design formula contains an unsafe column identifier: ${term}`);
		}
	}
	if (new Set(rawTerms).size !== rawTerms.length) {
		throw new Error("Scientific design formula contains duplicate column identifiers");
	}
	return rawTerms;
}

function resolveDesignTerms(
	params: ParsedAnalysisRunParams,
	scientificPlan?: AnalysisScientificPlan,
): string[] {
	const frozenFormula =
		typeof scientificPlan?.content?.formula === "string" ? scientificPlan.content.formula : undefined;
	if (frozenFormula) {
		const terms = parseSafeDesignFormula(frozenFormula);
		if (!terms.includes(params.contrast.conditionColumn)) {
			throw new Error(
				`Scientific design formula (${frozenFormula}) must include contrast conditionColumn ${params.contrast.conditionColumn}`,
			);
		}
		return terms;
	}
	const rawCovariates = params.spec.dataDesign?.analysisPlan?.covariates ?? [];
	const terms: string[] = [];
	for (const name of rawCovariates) {
		if (typeof name !== "string" || !DESIGN_COLUMN_PATTERN.test(name)) {
			throw new Error(`Invalid design covariate column identifier: ${String(name)}`);
		}
		if (name !== params.contrast.conditionColumn && !terms.includes(name)) terms.push(name);
	}
	terms.push(params.contrast.conditionColumn);
	return terms;
}

function resolveSampleIdColumn(params: ParsedAnalysisRunParams): string | null {
	const candidate = params.spec.dataDesign?.sampleSheet?.idColumn;
	if (typeof candidate !== "string" || !candidate.trim()) return null;
	if (!DESIGN_COLUMN_PATTERN.test(candidate)) {
		throw new Error(`Invalid sampleSheet.idColumn identifier: ${candidate}`);
	}
	return candidate;
}

export function buildBulkRnaseqScript(
	params: ParsedAnalysisRunParams,
	relativeRunDir: string,
	scientificPlan?: AnalysisScientificPlan,
): string {
	const outputPath = `${relativeRunDir}/differential-results.tsv`;
	const designTerms = resolveDesignTerms(params, scientificPlan);
	const sampleIdColumn = resolveSampleIdColumn(params);
	const designTermsR = `c(${designTerms.map((term) => JSON.stringify(term)).join(", ")})`;
	const sampleColR = sampleIdColumn ? JSON.stringify(sampleIdColumn) : "NULL";
	return [
		"# Workflow: drone/deseq2-counts@1.0.0 (adapter: bulk-rnaseq@1.1.0)",
		"suppressPackageStartupMessages(library(DESeq2))",
		`count_path <- ${JSON.stringify(params.inputs.countMatrix)}`,
		`design_path <- ${JSON.stringify(params.inputs.sampleDesign)}`,
		`out_path <- ${JSON.stringify(outputPath)}`,
		`cond_col <- ${JSON.stringify(params.contrast.conditionColumn)}`,
		`num_level <- ${JSON.stringify(params.contrast.numerator)}`,
		`den_level <- ${JSON.stringify(params.contrast.denominator)}`,
		`sample_col <- ${sampleColR}`,
		`design_terms <- ${designTermsR}`,
		"counts <- as.matrix(read.delim(count_path, row.names = 1, check.names = FALSE))",
		"coldata <- read.delim(design_path, check.names = FALSE)",
		"if (!is.null(sample_col) && sample_col %in% colnames(coldata)) {",
		"  rownames(coldata) <- as.character(coldata[[sample_col]])",
		"} else if (ncol(coldata) >= 1 && !all(rownames(coldata) %in% colnames(counts))) {",
		"  first_col <- as.character(coldata[[1]])",
		"  if (!any(is.na(first_col)) && !anyDuplicated(first_col) && any(first_col %in% colnames(counts))) {",
		"    rownames(coldata) <- first_col",
		"  }",
		"}",
		"missing_samples <- setdiff(rownames(coldata), colnames(counts))",
		"if (length(missing_samples) > 0) {",
		'  stop(paste0("Count matrix is missing samples declared in sample design: ", paste(missing_samples, collapse = ", ")))',
		"}",
		"counts <- counts[, rownames(coldata), drop = FALSE]",
		"for (term in design_terms) {",
		'  if (!(term %in% colnames(coldata))) stop(paste0("Missing design column in sample design: ", term))',
		"  coldata[[term]] <- factor(coldata[[term]])",
		"}",
		'design_formula <- as.formula(paste0("~ ", paste(paste0("`", design_terms, "`"), collapse = " + ")))',
		"dds <- DESeqDataSetFromMatrix(countData = round(counts), colData = coldata, design = design_formula)",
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
