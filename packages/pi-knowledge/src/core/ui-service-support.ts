// Project, binding and display helpers moved verbatim out of ui-service.ts.
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { KnowledgeBinding } from "./config.js";
import { projectIdentity, readKnowledgeBinding } from "./config.js";
import type { MemoryNoteInput } from "./memory-note.js";
import { loadWorkspaceConfig } from "./runtime-host.js";
import type { SemanticConfig } from "./semantic-settings.js";
import { getKnowledgeService } from "./service.js";
import { normalizeSourceLinks } from "./source-links.js";

export type ProjectInfo =
	| { cwd: null; project: null; legacyProjectVault: null; projectError?: undefined }
	| { cwd: string; project: string; legacyProjectVault: string | null; projectError?: string };
export type UiService = Awaited<ReturnType<typeof getKnowledgeService>>;
export interface ReviewPreviewEntry {
	binding: KnowledgeBinding;
	service: UiService;
	project: string;
	cwd: string;
	id: string;
	hash: string;
	expires: number;
}
export interface SetupProfile {
	libraryTypes: string[];
	projectTypes: string[];
	[key: string]: unknown;
}
export interface DiscoveryIdeaInput {
	title?: unknown;
	idea?: unknown;
	basis?: unknown;
	test?: unknown;
	whyOverlooked?: unknown;
}
export interface SemanticJob {
	requestId: string;
	controller: AbortController;
}
export interface SemanticInput {
	cwd?: string | null;
	bindingRevision?: number;
	requestId?: string;
	limit?: number;
	expectedSettingsRevision?: number;
	config?: Partial<SemanticConfig>;
}
/** The panel always sends `config`; the `= { config: {} }` default is only seen by calls that throw first. */
export interface UiSemanticSettingsInput extends SemanticInput {
	config: Partial<SemanticConfig>;
}
export interface TopicInput {
	cwd?: string;
	bindingRevision?: number;
	query?: unknown;
	id?: unknown;
	expectedRevision?: number;
}
export interface MemoryInput {
	cwd?: string | null;
	query?: string;
	limit?: number;
	memory?: MemoryNoteInput;
}

export interface UiKnowledgeOverviewInput {
	cwd?: string | null;
	sessionId?: string | null;
}
export interface UiKnowledgeSetupPreviewInput {
	cwd?: string | null;
	path?: unknown;
}
export interface UiKnowledgeJobsInput {
	cwd?: string | null;
	offset?: number;
	limit?: number;
	revision?: number;
}
export interface UiKnowledgeReviewsInput {
	cwd?: string | null;
	offset?: number;
	limit?: number;
	revision?: number;
}
export interface UiKnowledgePreviewReviewInput {
	cwd?: string | null;
	id: string;
	revision?: number;
}
export interface UiKnowledgeDecideReviewInput {
	cwd?: string | null;
	token: string;
	decision: string;
}
export interface UiKnowledgeReadNoteInput {
	cwd?: string | null;
	path: string;
	startLine?: number;
	revision?: number;
}
export interface UiKnowledgeMaintenanceInput {
	cwd?: string | null;
	action: string;
	revision: number;
	id: string;
	expectedHash: string;
}
export interface UiKnowledgeMaintenanceWikiInput {
	cwd?: string;
	sourcePath: string;
	title?: string;
	markdown?: unknown;
	rationale?: unknown;
	revision?: number | null;
}
export interface UiKnowledgeOpenTargetInput {
	cwd?: string | null;
	path?: string | null;
	revision?: number;
}
export interface UiSearchKnowledgeInput {
	cwd?: string | null;
	bindingRevision?: number;
	query?: string;
	limit?: number;
}
export interface UiKnowledgeGraphInput {
	revision?: number;
	limit?: number;
	view?: string;
	mergeMirrors?: boolean;
}

/** Narrowing form of `Number.isSafeInteger`; the runtime check is unchanged. */
export const safeInteger = (value: unknown): value is number => Number.isSafeInteger(value);
/** Reads `.message` exactly as the untyped code did, for every thrown value. */
export const errorMessage = (error: unknown) => (error as Error).message;
/** fs-style rejections carry `code`; other thrown values read it as before. */
export const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;
/** Same as `error?.code` in the untyped code. */
export const optionalErrorCode = (error: unknown) =>
	(error as NodeJS.ErrnoException | null | undefined)?.code;

export function pathCwd(cwd: string | null | undefined): string | null {
	if (cwd !== null && cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd)))
		throw new Error("Workspace must be an absolute path");
	return cwd ? resolve(cwd) : null;
}
export async function projectAt(input: string | null | undefined): Promise<ProjectInfo> {
	const cwd = pathCwd(input);
	if (!cwd) return { cwd: null, project: null, legacyProjectVault: null };
	let raw: { knowledgeProjectId?: unknown; obsidianVault?: unknown } = {};
	try {
		raw = JSON.parse(await readFile(join(cwd, ".pi/research-workspace.json"), "utf8"));
	} catch (error) {
		if (errorCode(error) !== "ENOENT")
			return {
				cwd,
				project: projectIdentity(cwd),
				legacyProjectVault: null,
				projectError: "Project configuration could not be read",
			};
	}
	return {
		cwd,
		project: projectIdentity(cwd, raw.knowledgeProjectId),
		legacyProjectVault: typeof raw.obsidianVault === "string" ? raw.obsidianVault : null,
	};
}
export async function bound(revision: unknown) {
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("No application knowledge Vault is bound");
	if (revision !== undefined && revision !== binding.revision)
		throw new Error("Knowledge binding changed; refresh this panel before acting");
	return { binding, service: await getKnowledgeService(binding) };
}
export function requireProject(projectInfo: ProjectInfo) {
	if (projectInfo.projectError) throw new Error(projectInfo.projectError);
	if (!projectInfo.project) throw new Error("Choose a project workspace first");
	return projectInfo.project;
}
export async function explainerLinksForDisplay(binding: KnowledgeBinding, notePath: string, text: unknown) {
	if (!notePath.startsWith("Library/Explainers/") || typeof text !== "string") return null;
	let root: string;
	try {
		root = await realpath(join(binding.vault, "Attachments", "Explainers"));
	} catch {
		return null;
	}
	const base = dirname(join(binding.vault, notePath));
	let output = text,
		count = 0;
	const matches = [
		...text.matchAll(
			/\]\((\.\.\/\.\.\/Attachments\/Explainers\/[a-z0-9-]+\/[A-Za-z0-9._-]+\.(?:html?|md))\)/g,
		),
	].slice(0, 20);
	for (const match of matches) {
		try {
			const actual = await realpath(resolve(base, match[1])),
				rel = relative(root, actual),
				info = await lstat(actual);
			if (!info.isFile() || info.isSymbolicLink() || isAbsolute(rel) || rel === ".." || rel.startsWith("../"))
				continue;
			output = output.replace(`](${match[1]})`, `](${pathToFileURL(actual).href})`);
			count++;
		} catch {
			/* missing/stale attachment remains a relative link */
		}
	}
	return count ? output : null;
}
/** Legacy bare `results/` source lines become display links; returns the lines only when one was linked. */
export async function linkLegacySources(
	text: string,
	cwd: string,
	binding: KnowledgeBinding,
	project: string,
) {
	const config = await loadWorkspaceConfig(cwd),
		lines = text.split("\n");
	let inSources = false,
		fence: string | null = null,
		linked = 0;
	for (let i = 0; i < lines.length && linked < 20; i++) {
		const line = lines[i],
			mark = line.trim().match(/^(`{3,}|~{3,})/)?.[1];
		if (mark) {
			if (!fence) fence = mark[0];
			else if (mark[0] === fence) fence = null;
			continue;
		}
		if (fence) continue;
		if (/^## /u.test(line)) {
			inSources = /^## Sources\s*$/iu.test(line);
			continue;
		}
		const raw = inSources ? line.match(/^- (results\/[^\r\n]+)$/)?.[1] : null;
		if (!raw) continue;
		const result = await normalizeSourceLinks([raw], {
			cwd,
			vault: binding.vault,
			resultsRoot: config.resultsRoot as string | undefined, // workspace config is open JSON
			project,
		});
		if (!result.unresolved.length) {
			lines[i] = `- ${result.links[0]}`;
			linked++;
		}
	}
	return linked ? lines.join("\n") : null;
}
