import { stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RUN_ON_CUSTOM_TYPE } from "../contracts.js";
import { resolveSshHosts } from "../ssh-hosts.js";
import { platformLine } from "./platform.js";

/** Bio data files larger than 4 MiB are blocked from whole-file `read` calls. */
export const LARGE_BIO_FILE_BYTES = 4 * 1024 * 1024;
/** Maximum line limit allowed for bounded slice reads on large bio files. */
export const BOUNDED_READ_MAX_LINES = 200;

const BIO_FORMATS: { test: RegExp; label: string; preview: string }[] = [
	{
		test: /\.(?:fastq|fq)(?:\.gz)?$/iu,
		label: "FASTQ",
		preview: "seqkit stats FILE; seqkit head -n 4 FILE (or: zcat -f FILE | head -n 8)",
	},
	{
		test: /\.(?:bam|cram|sam)$/iu,
		label: "SAM/BAM/CRAM",
		preview: "samtools view -H FILE | head; samtools flagstat FILE; samtools idxstats FILE",
	},
	{
		test: /\.(?:vcf|bcf)(?:\.gz)?$/iu,
		label: "VCF/BCF",
		preview: "bcftools view -h FILE | tail -n 5; bcftools stats FILE | grep ^SN",
	},
	{
		test: /\.(?:fa|fasta|fna|faa|ffn)(?:\.gz)?$/iu,
		label: "FASTA",
		preview: "seqkit stats FILE; seqkit fx2tab -n -l FILE | head",
	},
	{
		test: /\.(?:gff3?|gtf|bed)(?:\.gz)?$/iu,
		label: "annotation/intervals",
		preview: "head -n 20 FILE; cut -f3 FILE | sort | uniq -c",
	},
	{
		test: /\.(?:h5ad|loom|h5|mtx)(?:\.gz)?$/iu,
		label: "matrix",
		preview: "python -c 'import anndata; print(anndata.read_h5ad(\"FILE\"))'",
	},
];

export interface ReadGuardInput {
	path?: unknown;
	file_path?: unknown;
	limit?: unknown;
	offset?: unknown;
}

/**
 * Return a block reason when `read` tries to load a large (>4 MiB) bio data file whole.
 * Bounded slice reads (`limit` between 1 and 200 lines) are permitted for plain-text inspection.
 */
export async function largeBioFileReason(
	cwd: string,
	rawPath: unknown,
	options?: { limit?: unknown; thresholdBytes?: number },
): Promise<string | null> {
	if (typeof rawPath !== "string" || !rawPath) return null;
	if (
		typeof options?.limit === "number" &&
		Number.isFinite(options.limit) &&
		options.limit > 0 &&
		options.limit <= BOUNDED_READ_MAX_LINES
	) {
		return null;
	}
	const format = BIO_FORMATS.find((item) => item.test.test(rawPath));
	if (!format) return null;
	const fullPath = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
	let size: number;
	try {
		size = (await stat(fullPath)).size;
	} catch {
		return null;
	}
	const threshold = options?.thresholdBytes ?? LARGE_BIO_FILE_BYTES;
	if (size <= threshold) return null;
	const mb = (size / 1024 ** 2).toFixed(1);
	return `${rawPath} is a ${mb} MB ${format.label} file; reading it whole would flood the context. Inspect it with a preview command instead, e.g.: ${format.preview.replaceAll("FILE", rawPath)}`;
}

export type RunOn = "auto" | "local" | { host: string };

export function runOnLabel(value: RunOn): string {
	return value === "auto" ? "auto" : value === "local" ? "local" : value.host;
}

export const ENVIRONMENT_WORKFLOW =
	"Analysis environments: bio_environment (platform, tools, registered envs) -> bio_env_registry find + verify to reuse -> only if none, create with mamba/conda/uv/venv -> bio_env_registry record -> run inside the env. Remote: same steps with host=<alias> (each SSH connection requires approval).";

export function placementGuidance(value: RunOn): string {
	if (value === "local")
		return "Execution placement: the user chose LOCAL. Run analyses on this machine; do not move work to a remote host unless the user asks.";
	if (typeof value === "object")
		return `Execution placement: the user chose the remote host "${value.host}". Run heavy analyses there over SSH (each connection needs approval) and keep data on that host; only small results come back.`;
	return [
		"Execution placement (auto): before a heavy analysis, call bio_environment for this machine and, if useful, for registered hosts (ssh_hosts), then decide where to run and say why in one line.",
		"Prefer local when the needed tools are installed and the job fits local CPUs, RAM, and disk.",
		"Prefer a remote host when a required tool exists only there, the data already lives there, or the job needs more resources.",
		"The user can fix the choice with /run-on local, /run-on <host>, or /run-on auto.",
	].join(" ");
}

function parseRunOn(raw: string): RunOn {
	if (raw === "auto") return "auto";
	if (raw === "local") return "local";
	return { host: raw };
}

/** Register `/run-on`, `before_agent_start` platform/placement hints, and large bio file `read` guard. */
export function registerBioExtension(pi: ExtensionAPI): void {
	let runOn: RunOn = "auto";
	const restore = (ctx: ExtensionContext) => {
		runOn = "auto";
		try {
			const entries = ctx.sessionManager.getBranch() as {
				type?: string;
				customType?: string;
				data?: unknown;
			}[];
			for (const entry of entries) {
				if (entry.type === "custom" && entry.customType === RUN_ON_CUSTOM_TYPE) {
					const value = (entry.data as { runOn?: RunOn } | undefined)?.runOn;
					if (
						value === "auto" ||
						value === "local" ||
						(value && typeof value === "object" && typeof value.host === "string")
					) {
						runOn = value;
					}
				}
			}
		} catch {
			// Fresh session without branch entries.
		}
	};

	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));

	pi.registerCommand("run-on", {
		description: "Select execution target: auto, local, or <ssh-host-alias>",
		handler: async (args: string, ctx: ExtensionContext) => {
			const value = String(args || "").trim();
			if (value) {
				runOn = parseRunOn(value);
				pi.appendEntry(RUN_ON_CUSTOM_TYPE, { v: 1, runOn });
			} else if (ctx.hasUI && ctx.ui?.select) {
				const hosts = await resolveSshHosts(pi.events);
				const choices = ["auto", "local", ...hosts.map((h) => h.alias)];
				const picked = await ctx.ui.select("Select execution target (/run-on)", choices);
				if (picked) {
					runOn = parseRunOn(picked);
					pi.appendEntry(RUN_ON_CUSTOM_TYPE, { v: 1, runOn });
				}
			}
			if (ctx.hasUI) ctx.ui.notify(`Execution target: ${runOnLabel(runOn)}`, "info");
		},
	});

	pi.on("before_agent_start", (event) => {
		const section = [placementGuidance(runOn), platformLine(), ENVIRONMENT_WORKFLOW]
			.filter(Boolean)
			.join("\n\n");
		if (section && event.systemPromptOptions?.sections) {
			event.systemPromptOptions.sections["pi-lab-tools"] = section;
		}
	});

	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "read") return undefined;
		const input = event.input as ReadGuardInput | undefined;
		const reason = await largeBioFileReason(ctx.cwd, input?.path ?? input?.file_path, {
			limit: input?.limit,
		});
		return reason ? { block: true, reason } : undefined;
	});
}
