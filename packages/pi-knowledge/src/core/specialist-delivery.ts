import { randomUUID } from "node:crypto";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { type KnowledgeBinding, type KnowledgeConfigApi, withKnowledgeBinding } from "./config.js";
import { compatibilityKnowledgeRuntimeHost, type KnowledgeRuntimeHost } from "./runtime-host.js";
import type { SpecialistAnswer } from "./specialist-model-loop.js";
import type { SpecialistFailure, SpecialistSkip } from "./specialist-run-support.js";

/** The parent turn whose binding and ticket authorize the archive. */
export interface ExplainerTurn {
	binding: KnowledgeBinding;
	ticket: string;
	project: string;
	service: { evidenceReceipts(ticket: string, cwd: string, paths: string[]): Promise<{ sources: unknown }> };
}
/** The host publisher's open JSON, widened with the archive fields added below. */
export interface ArchivedExplainer {
	[field: string]: unknown;
	knowledge_status?: string;
	note?: string;
	result_file: string;
	producer: "knowledge-explainer";
	skill: string;
}
/** The completed explainer fields read here; a full SpecialistCompletion satisfies it. */
export interface ExplainerAnswer {
	status: "completed";
	data: Pick<SpecialistAnswer, "html" | "title" | "summary" | "source_paths">;
	skillName?: string | null;
}
export interface ExplainerInput<A> {
	runDir?: string;
	topicId?: string;
	answer: A;
}

const contained = (root: string, path: string) => {
	const rel = relative(root, path);
	return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};
/** A generated document is stored, never executed or opened automatically. */
export function validateSpecialistHtml(html: unknown) {
	if (typeof html !== "string" || html.length > 64000 || !/<html\b/i.test(html) || !/<body\b/i.test(html))
		throw new Error("Explainer must be one bounded HTML document");
	if (
		/<(?:script|iframe|frame|object|embed|base|form|link)\b|\bon[a-z]+\s*=|<meta\b[^>]*http-equiv\s*=|javascript\s*:|@import|url\s*\(/i.test(
			html,
		)
	)
		throw new Error("Explainer must be static and self-contained; active content was refused");
	if (/\bsrc\s*=\s*["']?(?!data:image\/)[^\s>]/i.test(html))
		throw new Error("Explainer external resources are not allowed");
	return html;
}
/** Delivery uses the same owner's binding context and host callbacks as the native tools. */
export function createSpecialistDelivery(
	runtime: Pick<KnowledgeRuntimeHost, "loadWorkspaceConfig" | "publishExplainer">,
	bindings: Pick<KnowledgeConfigApi, "withKnowledgeBinding">,
) {
	async function saveSpecialistExplainer(
		c: ExplainerTurn,
		ctx: { cwd: string },
		input: ExplainerInput<ExplainerAnswer>,
	): Promise<ArchivedExplainer>;
	async function saveSpecialistExplainer<A extends SpecialistSkip | SpecialistFailure>(
		c: ExplainerTurn,
		ctx: { cwd: string },
		input: ExplainerInput<A | ExplainerAnswer>,
	): Promise<ArchivedExplainer | A>;
	async function saveSpecialistExplainer(
		c: ExplainerTurn,
		ctx: { cwd: string },
		{ runDir, topicId, answer }: ExplainerInput<SpecialistSkip | SpecialistFailure | ExplainerAnswer>,
	) {
		if (answer.status !== "completed") return answer;
		const html = validateSpecialistHtml(answer.data.html),
			config = await runtime.loadWorkspaceConfig(ctx.cwd);
		// Workspace config is open JSON; realpath rejects a non-string resultsRoot as before.
		const root = await realpath(config.resultsRoot as string),
			run = await realpath(resolve(ctx.cwd, runDir || ""));
		if (
			!contained(root, run) ||
			relative(root, run).split(sep).length !== 2 ||
			!run.split(sep).slice(-1)[0].startsWith("run-") ||
			!(await lstat(join(run, "metadata.json"))).isFile()
		)
			throw new Error("Explainer destination must be an existing research run");
		return bindings.withKnowledgeBinding(c.binding, async () => {
			const artifactPath = join(run, `show-me-${randomUUID()}.html`);
			// Recheck evidence versions immediately before archive; no child-minted parent proof.
			const sources = await c.service.evidenceReceipts(c.ticket, ctx.cwd, answer.data.source_paths);
			await mkdir(run, { recursive: true });
			await writeFile(artifactPath, html, { flag: "wx", mode: 0o600 });
			// The host publisher returns open JSON; the tools read knowledge_status and note.
			const archived = (await runtime.publishExplainer({
				cwd: ctx.cwd,
				project: c.project,
				topicId,
				title: answer.data.title,
				artifactPath,
				summary: answer.data.summary,
				sources: sources.sources,
			})) as Record<string, unknown>;
			return {
				...archived,
				result_file: artifactPath,
				producer: "knowledge-explainer",
				skill: answer.skillName || "show-me",
			};
		});
	}

	return { saveSpecialistExplainer };
}

// pi-knowledge 0.2 compatibility. Remove once every native/Desktop consumer uses
// the same explicitly composed 0.3 runtime owner instead of module facades.
export const { saveSpecialistExplainer } = createSpecialistDelivery(compatibilityKnowledgeRuntimeHost, {
	withKnowledgeBinding,
});
