// Human-facing host API; no model calls, no new approval tool.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { knowledgeDirectory, readKnowledgeBinding, withKnowledgeBinding } from "./config.js";
import { collectRecentNotes, DAILY_DISCOVERY_LIMITS, ideaNoteMarkdown } from "./daily-discovery.js";
import { safeNotePath } from "./files.js";
import { runNavigationMaintenance } from "./maintenance.js";
import { memoryNoteMarkdown, memoryNoteSlug } from "./memory-note.js";
import { readReviewMode, saveReviewMode } from "./review-policy.js";
import {
	inspectObsidianSetup,
	inspectSetupDirectory,
	LAYOUT,
	researchSetupOptions,
	resolveSetupVault,
	runtimeSlot,
} from "./runtime-host.js";
import { getKnowledgeService } from "./service.js";
import type {
	KnowledgeRecentByCategoryResponse,
	KnowledgeSearchResponse,
	KnowledgeStatusResponse,
} from "./service-types.js";
import { setSpecialistSettings, specialistSettings } from "./specialist-host.js";
import {
	bound,
	type DiscoveryIdeaInput,
	errorMessage,
	explainerLinksForDisplay,
	linkLegacySources,
	type MemoryInput,
	optionalErrorCode,
	pathCwd,
	projectAt,
	type ReviewPreviewEntry,
	requireProject,
	type SemanticInput,
	type SemanticJob,
	type SetupProfile,
	safeInteger,
	type TopicInput,
	type UiKnowledgeDecideReviewInput,
	type UiKnowledgeGraphInput,
	type UiKnowledgeJobsInput,
	type UiKnowledgeMaintenanceInput,
	type UiKnowledgeMaintenanceWikiInput,
	type UiKnowledgeOpenTargetInput,
	type UiKnowledgeOverviewInput,
	type UiKnowledgePreviewReviewInput,
	type UiKnowledgeReadNoteInput,
	type UiKnowledgeReviewsInput,
	type UiKnowledgeSetupPreviewInput,
	type UiSearchKnowledgeInput,
	type UiSemanticSettingsInput,
} from "./ui-service-support.js";
import { flowFor, invalidateKnowledgeUi, knowledgeAnswerRate } from "./ui-state.js";
import {
	decideWikiProposal,
	listWikiProposals,
	previewWikiProposal,
	stageWikiProposal,
	undoWikiUpdate,
	wikiHistory,
} from "./wiki-review.js";

export { knowledgeMaintenanceTopic } from "./maintenance-topic.js";

type UiCwd = string | null | undefined;
const runtimeState = runtimeSlot("knowledge", "uiService", () => ({
	previews: new Map<string, ReviewPreviewEntry>(),
	maintenance: new Set<string>(),
	semanticJobs: new Map<string, SemanticJob>(),
	dispose() {
		this.previews.clear();
		this.maintenance.clear();
		this.semanticJobs.clear();
	},
}));
const MAX_PREVIEWS = 64;
export async function knowledgeOverview({ cwd = null, sessionId = null }: UiKnowledgeOverviewInput = {}) {
	const project = await projectAt(cwd);
	if (!knowledgeDirectory())
		return { enabled: false, bound: false, scope: "application", ...project, flow: null };
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding)
		return {
			enabled: true,
			bound: false,
			scope: "application",
			...project,
			flow: sessionId ? flowFor(sessionId) : null,
		};
	let index: KnowledgeStatusResponse | null = null,
		error: string | null = null,
		recentNotes: Record<string, unknown>[] = [],
		recentByCategory: KnowledgeRecentByCategoryResponse | null = null;
	try {
		if (!(await stat(binding.vault)).isDirectory()) throw new Error("Vault is not a directory");
		const service = await getKnowledgeService(binding);
		recentNotes =
			(await service.request("recentNotes", { project: project.project, limit: 10 }))?.items || [];
		try {
			recentByCategory = await service.request("recentByCategory", { project: project.project, limit: 10 });
		} catch {
			// An older worker without the operation keeps the plain recent list.
			recentByCategory = null;
		}
		index = await service.request("status", { flushPending: true });
	} catch (e) {
		error = String(errorMessage(e)).slice(0, 500);
	}
	let settings: Awaited<ReturnType<typeof specialistSettings>> | undefined, settingsError: string | undefined;
	try {
		settings = await specialistSettings();
	} catch (e) {
		settingsError = String(errorMessage(e)).slice(0, 300);
	}
	return {
		enabled: true,
		bound: true,
		reviewMode: await readReviewMode(),
		wikiHistory:
			project.project && !error
				? (await wikiHistory(await getKnowledgeService(binding), project.project)).slice(0, 10)
				: [],
		recentNotes,
		recentByCategory: recentByCategory?.groups || null,
		recentCategoryCounts: recentByCategory?.counts || null, // same scope as the groups, for the tabs
		localAnswerRate: (sessionId ? flowFor(sessionId)?.localAnswerRate : null) ?? knowledgeAnswerRate(),
		scope: "application",
		binding,
		...project,
		index,
		error,
		specialistSettings: settings,
		specialistSettingsError: settingsError,
		flow: sessionId ? flowFor(sessionId) : null,
	};
}
export async function knowledgeSetupPreview({ cwd = null, path = null }: UiKnowledgeSetupPreviewInput = {}) {
	const workspace = pathCwd(cwd),
		binding = await readKnowledgeBinding();
	const supplied = typeof path === "string" ? path.trim() : "";
	const vault = supplied ? resolveSetupVault(supplied, workspace || "/") : binding?.vault || null;
	const context = workspace
		? await inspectObsidianSetup({ cwd: workspace, vault })
		: { workspace: null, vault: vault ? await inspectSetupDirectory(vault) : null };
	// The host's setup options are untyped at the runtime-host seam.
	const options = researchSetupOptions() as { profiles: SetupProfile[] };
	const profiles = options.profiles.map((profile) => ({
		...profile,
		directories: [
			"Home.md",
			"Wiki/Index.md",
			"Inbox/Index.md",
			"Library/Index.md",
			"Projects/Index.md",
			"Indexes/Knowledge.md",
			...profile.libraryTypes.map((type) => `Library/${type}/`),
			"Projects/<project>/Context.md",
			"Projects/<project>/Index.md",
			...profile.projectTypes.map((type) => `Projects/<project>/${type}/`),
			...Object.keys(LAYOUT.templates).map((name) => `Templates/${name}.md`),
		],
	}));
	return {
		path: vault,
		scope: "application",
		bindingRevision: binding?.revision || 0,
		context,
		options: { ...options, profiles },
		templateSamples: Object.entries(LAYOUT.templates).map(([name, type]) => ({
			path: `Templates/${name}.md`,
			text: LAYOUT.noteTemplate.replace("{{type}}", type),
		})),
		warning:
			"Read-only preview. Project folders are created for confirmed projects, not automatically for every open directory. Setup still requires the skill interview and a separate write confirmation.",
	};
}
export async function knowledgeJobs({
	cwd = null,
	offset = 0,
	limit = 20,
	revision,
}: UiKnowledgeJobsInput = {}) {
	const { service } = await bound(revision),
		{ project } = await projectAt(cwd);
	return service.request("uiJobs", { project, offset, limit });
}
export async function knowledgeReviews({ cwd, offset = 0, limit = 15, revision }: UiKnowledgeReviewsInput) {
	const { service } = await bound(revision),
		{ project } = await projectAt(cwd);
	if (!project) return { items: [], problems: [], total: 0, offset: 0, nextOffset: null };
	if (
		!Number.isInteger(offset) ||
		offset < 0 ||
		offset > 100 ||
		!Number.isInteger(limit) ||
		limit < 1 ||
		limit > 25
	)
		throw new Error("Invalid review page");
	const all = await listWikiProposals(service, project),
		items = all.items.slice(offset, offset + limit);
	return {
		items,
		problems: all.problems,
		total: all.items.length,
		offset,
		nextOffset: offset + items.length < all.items.length ? offset + items.length : null,
	};
}
export async function knowledgePreviewReview({ cwd, id, revision }: UiKnowledgePreviewReviewInput) {
	const { binding, service } = await bound(revision),
		{ project, cwd: workspace } = await projectAt(cwd);
	if (!project) throw new Error("Choose the originating project to review its proposal");
	const preview = await previewWikiProposal(service, id, project),
		token = randomUUID();
	const expires = Date.now() + 10 * 60 * 1000;
	runtimeState.previews.set(token, {
		binding,
		service,
		project,
		cwd: workspace,
		id,
		hash: preview.proposalHash,
		expires,
	});
	while (runtimeState.previews.size > MAX_PREVIEWS)
		runtimeState.previews.delete(runtimeState.previews.keys().next().value as string); // size > MAX_PREVIEWS
	const { lastWikiModelReview } = await import("./wiki-model-review.js");
	return {
		...preview,
		modelReview: await lastWikiModelReview(service, id, preview.proposalHash),
		reviewToken: token,
		tokenExpiresAt: expires,
		vault: binding.vault,
		bindingRevision: binding.revision,
	};
}
export function consumeKnowledgeReviewPreview(cwd: UiCwd, token: string) {
	const entry = runtimeState.previews.get(token);
	if (!entry || entry.cwd !== pathCwd(cwd) || entry.expires < Date.now())
		throw new Error("Review expired; open the exact preview again");
	runtimeState.previews.delete(token);
	return entry;
}
/** Host adapter seam for the UI preview registry; distinct from the runtime host callback. */
export const consumeKnowledgeReviewPreviewEntry = consumeKnowledgeReviewPreview;
export async function knowledgeDecideReview({ cwd, token, decision }: UiKnowledgeDecideReviewInput) {
	if (!["apply", "reject"].includes(decision)) throw new Error("Invalid Wiki decision");
	const entry = consumeKnowledgeReviewPreview(cwd, token);
	const result = await decideWikiProposal(entry.service, entry.id, entry.project, entry.hash, decision);
	invalidateKnowledgeUi();
	return result;
}
export async function knowledgeReadNote({
	cwd = null,
	path,
	startLine = 1,
	revision,
}: UiKnowledgeReadNoteInput) {
	const { binding, service } = await bound(revision),
		{ project } = await projectAt(cwd);
	if (!Number.isSafeInteger(startLine) || startLine < 1) throw new Error("Invalid start line");
	// Human reads intentionally do not grant any model read receipt.
	const page = await service.request("read", {
		path,
		project,
		startLine,
		maxChars: 6000,
		reviewMaxChars: 1600,
	});
	// Legacy bare results paths get a display-only link, only for the matching project.
	// Preserve original bytes/hash and never guess a different project's source location.
	const owner = page.text?.match(/^project:\s*["']?([a-z0-9-]+)/m)?.[1];
	const displayText = await explainerLinksForDisplay(binding, path, page.text);
	if (cwd && owner === project && startLine === 1) {
		const linked = await linkLegacySources(displayText || page.text, cwd, binding, project);
		if (linked) return { ...page, displayText: linked, displayLinkBase: cwd };
	}
	if (displayText) return { ...page, displayText, displayLinkBase: binding.vault };
	return page;
}
export async function knowledgeMaintenance({
	cwd = null,
	action,
	revision,
	id,
	expectedHash,
}: UiKnowledgeMaintenanceInput) {
	const { binding, service } = await bound(revision),
		{ project } = await projectAt(cwd);
	if (!Number.isSafeInteger(revision) || revision < 1)
		throw new Error("Refresh binding before changing review settings");
	if (["review-automatic", "review-strict"].includes(action)) {
		const result = await withKnowledgeBinding(binding, () => saveReviewMode(action.slice(7)));
		invalidateKnowledgeUi();
		return result;
	}
	if (action === "undo-wiki") {
		if (!project) throw new Error("Choose a project before undo");
		return undoWikiUpdate(service, project, id, expectedHash);
	}
	if (!["reconcile", "refresh-navigation"].includes(action)) throw new Error("Unknown maintenance action");
	if (!Number.isSafeInteger(revision) || revision < 1)
		throw new Error("Refresh the binding before maintenance");
	const key = `${binding.vaultId}:${binding.revision}`;
	if (runtimeState.maintenance.has(key)) throw new Error("Knowledge maintenance is already running");
	runtimeState.maintenance.add(key);
	try {
		const result = await withKnowledgeBinding(binding, () =>
			action === "reconcile" ? service.request("reconcile") : runNavigationMaintenance(service, project, 5),
		);
		invalidateKnowledgeUi();
		return result;
	} finally {
		runtimeState.maintenance.delete(key);
	}
}

export async function knowledgeMaintenanceWiki({
	cwd = process.cwd(),
	sourcePath,
	title,
	markdown,
	rationale,
	revision = null,
}: UiKnowledgeMaintenanceWikiInput) {
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("No application knowledge Vault is bound");
	if (!safeInteger(revision) || revision < 1 || binding.revision !== revision)
		throw new Error("Knowledge binding changed; refresh maintenance before review");
	const project = requireProject(await projectAt(cwd));
	return withKnowledgeBinding(binding, async () => {
		const service = await getKnowledgeService(binding);
		const prepared = await service.prepare({ cwd, project, query: title });
		await service.read(prepared.ticket, cwd, { path: sourcePath, maxChars: 4000 });
		const slug = String(title ?? "")
			.toLocaleLowerCase()
			.replace(/[^\p{L}\p{N}]+/gu, "-")
			.replace(/^-+|-+$/gu, "")
			.slice(0, 120);
		if (!slug) throw new Error("Wiki candidate title is empty");
		return stageWikiProposal(service, prepared.ticket, cwd, {
			path: `Wiki/${slug}.md`,
			title,
			markdown,
			rationale,
			source_paths: [sourcePath],
		});
	});
}
export async function knowledgeOpenTarget({ cwd = null, path = null, revision }: UiKnowledgeOpenTargetInput) {
	const { binding } = await bound(revision);
	const { project } = await projectAt(cwd);
	if (path) {
		const { canRead, validateNote } = await import("./files.js");
		validateNote(path);
		if (!canRead(path, project)) throw new Error("Note is outside shared/current-project scope");
		return { path: await safeNotePath(binding.vault, path), kind: "note" };
	}
	if (!(await stat(binding.vault)).isDirectory()) throw new Error("Vault is unavailable");
	return { path: binding.vault, kind: "vault" };
}

export const knowledgeSpecialistSettings = (input: Parameters<typeof setSpecialistSettings>[0]) =>
	setSpecialistSettings(input);

export async function knowledgeSemanticStatus({ cwd = null, bindingRevision }: SemanticInput = {}) {
	const { service } = await bound(bindingRevision),
		{ project, projectError } = await projectAt(cwd);
	if (projectError) throw new Error(projectError);
	return service.semanticStatus({ project: project || undefined });
}

export async function saveKnowledgeSemanticSettings(
	{ config, bindingRevision, expectedSettingsRevision }: UiSemanticSettingsInput = { config: {} },
) {
	if (!safeInteger(bindingRevision) || !safeInteger(expectedSettingsRevision))
		throw new Error("Binding and settings revisions are required");
	const { binding, service } = await bound(bindingRevision);
	return withKnowledgeBinding(binding, () =>
		service.saveSemanticSettings(config, bindingRevision, expectedSettingsRevision),
	);
}

export async function testKnowledgeSemanticProvider({ config, bindingRevision }: SemanticInput = {}) {
	if (!safeInteger(bindingRevision)) throw new Error("Binding revision is required");
	const { binding, service } = await bound(bindingRevision);
	if (!config?.enabled || config.provider === "none")
		return { ok: true, provider: "none", model: config?.model || "", dimension: 0 };
	return withKnowledgeBinding(binding, () => service.testSemanticProvider(config, bindingRevision, {}));
}

export async function indexKnowledgeSemantic({
	cwd,
	bindingRevision,
	requestId,
	limit = 8,
}: SemanticInput = {}) {
	if (typeof cwd !== "string" || !cwd) throw new Error("Project cwd is required for semantic indexing");
	if (typeof requestId !== "string" || !requestId) throw new Error("Index request id is required");
	if (!safeInteger(bindingRevision)) throw new Error("Binding revision is required");
	if (!safeInteger(limit) || limit < 1 || limit > 16) throw new Error("Semantic index limit must be 1–16");
	const { binding, service } = await bound(bindingRevision),
		projectInfo = await projectAt(cwd),
		project = requireProject(projectInfo),
		key = `${binding.vaultId}:${project}`;
	if (runtimeState.semanticJobs.has(key))
		throw new Error("Semantic indexing is already running for this project");
	const controller = new AbortController(),
		job = { requestId, controller };
	runtimeState.semanticJobs.set(key, job);
	try {
		return await withKnowledgeBinding(binding, () =>
			service.rebuildSemanticIndex({
				limit: Math.max(1, Math.min(16, limit)),
				project,
				signal: controller.signal,
			}),
		);
	} finally {
		if (runtimeState.semanticJobs.get(key) === job) runtimeState.semanticJobs.delete(key);
	}
}

export async function cancelKnowledgeSemanticIndex({ cwd, bindingRevision, requestId }: SemanticInput = {}) {
	if (typeof cwd !== "string" || !cwd) throw new Error("Project cwd is required for semantic indexing");
	if (!Number.isSafeInteger(bindingRevision)) throw new Error("Binding revision is required");
	const { binding } = await bound(bindingRevision),
		project = requireProject(await projectAt(cwd)),
		key = `${binding.vaultId}:${project}`,
		job = runtimeState.semanticJobs.get(key);
	if (!job || job.requestId !== requestId) throw new Error("No matching semantic index request is running");
	job.controller.abort();
}

export async function getKnowledgeTopics({ cwd, bindingRevision, query = "" }: TopicInput = {}) {
	if (typeof cwd !== "string" || !cwd) throw new Error("Project cwd is required for topics");
	if (!Number.isSafeInteger(bindingRevision)) throw new Error("Binding revision is required");
	const { binding } = await bound(bindingRevision),
		project = requireProject(await projectAt(cwd)),
		mod = await import("./topic-memory.js"),
		memory = await mod.createTopicMemory({ binding, project });
	return withKnowledgeBinding(binding, () =>
		memory.list(typeof query === "string" ? query.slice(0, 200) : "", { includeArchived: true }),
	);
}

export async function archiveKnowledgeTopic({ cwd, bindingRevision, id, expectedRevision }: TopicInput = {}) {
	if (typeof cwd !== "string" || !cwd) throw new Error("Project cwd is required for topics");
	if (!safeInteger(bindingRevision) || !safeInteger(expectedRevision))
		throw new Error("Binding and topic revisions are required");
	if (typeof id !== "string" || !id) throw new Error("Topic id is required");
	const { binding } = await bound(bindingRevision),
		project = requireProject(await projectAt(cwd)),
		mod = await import("./topic-memory.js"),
		memory = await mod.createTopicMemory({ binding, project });
	return withKnowledgeBinding(binding, () => memory.archive(id, expectedRevision));
}

/**
 * 知识库视图的搜索框：只读、不需要会话 ticket；范围 = 共享知识 + 当前项目（无项目时只查共享）。
 */
export async function searchKnowledge({
	cwd = null,
	bindingRevision,
	query,
	limit = 12,
}: UiSearchKnowledgeInput = {}) {
	if (typeof query !== "string" || !query.trim()) throw new Error("Search query is required");
	if (!Number.isSafeInteger(bindingRevision)) throw new Error("Binding revision is required");
	const { binding, service } = await bound(bindingRevision);
	const info = await projectAt(cwd);
	return withKnowledgeBinding(binding, async () => {
		const found = await service.request("search", {
			query: query.trim().slice(0, 200),
			limit: Math.max(1, Math.min(12, Math.floor(limit) || 12)),
			project: info.project || "",
		});
		return {
			query: found.query,
			hits: found.hits.map((hit) => ({
				path: hit.path,
				title: hit.title,
				kind: hit.kind,
				text: typeof hit.text === "string" ? hit.text.slice(0, 600) : "",
			})),
			complete: Boolean(found.complete),
			warning: found.warning ?? null,
		};
	});
}

/**
 * 一篇笔记的双向链接（出链 + 反链），供笔记查看器显示。
 */
export async function knowledgeNoteLinks({ path, revision }: { path?: string; revision?: number } = {}) {
	if (typeof path !== "string" || !path) throw new Error("Note path is required");
	const { binding, service } = await bound(revision);
	return withKnowledgeBinding(binding, () => service.request("noteLinks", { path }));
}

/**
 * 知识网络：笔记与 [[链接]] 组成的图（按连接数取前 limit 个节点）。
 */
export async function knowledgeGraph({
	revision,
	limit = 200,
	view = "semantic",
	mergeMirrors = true,
}: UiKnowledgeGraphInput = {}) {
	const { binding, service } = await bound(revision);
	return withKnowledgeBinding(binding, () => service.request("graph", { limit, view, mergeMirrors }));
}

/**
 * 每日发现的输入：上次运行后更新的笔记（NEW）+ 用它们的标题在本地检索到的相关旧笔记（OLD）。
 * 只读；没有绑定 Vault 或没有新笔记时返回空。
 */
export async function dailyDiscoveryContext({ sinceMs = 0 }: { sinceMs?: unknown } = {}) {
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) return { bound: false, fresh: [], related: [] };
	const fresh = await collectRecentNotes(binding.vault, Number(sinceMs) || 0);
	if (!fresh.length) return { bound: true, fresh, related: [] };
	const service = await getKnowledgeService(binding);
	const seen = new Set(fresh.map((note) => note.path));
	const related: { path: string; title?: string; text: string; mtime: number }[] = [];
	await withKnowledgeBinding(binding, async () => {
		for (const note of fresh) {
			if (related.length >= DAILY_DISCOVERY_LIMITS.maxRelatedNotes) break;
			let found: KnowledgeSearchResponse;
			try {
				found = await service.request("search", { query: note.title.slice(0, 120), limit: 4, project: "" });
			} catch {
				continue;
			}
			for (const hit of found.hits || []) {
				if (seen.has(hit.path) || hit.kind === "explainer") continue;
				seen.add(hit.path);
				related.push({
					path: hit.path,
					title: hit.title,
					text: String(hit.text || "").slice(0, DAILY_DISCOVERY_LIMITS.maxNoteChars),
					mtime: 0,
				});
				if (related.length >= DAILY_DISCOVERY_LIMITS.maxRelatedNotes) break;
			}
		}
	});
	return { bound: true, fresh, related };
}

/**
 * 用户认可的想法存为 Library/Ideas 下的新笔记（只新建、不覆盖），并通知索引。
 */
export async function saveDiscoveryIdea({ idea }: { idea?: DiscoveryIdeaInput } = {}) {
	if (!idea || typeof idea.title !== "string" || !idea.title.trim())
		throw new Error("Idea title is required");
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("No application knowledge Vault is bound");
	const base =
		idea.title
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 72) || `idea-${createHash("sha256").update(idea.title).digest("hex").slice(0, 12)}`;
	const directory = join(binding.vault, "Library", "Ideas");
	await mkdir(directory, { recursive: true });
	const text = ideaNoteMarkdown(
		{
			title: idea.title.trim().slice(0, 160),
			idea: String(idea.idea || ""),
			basis: Array.isArray(idea.basis)
				? idea.basis.filter((path: unknown): path is string => typeof path === "string")
				: [],
			test: String(idea.test || ""),
			whyOverlooked: String(idea.whyOverlooked || ""),
		},
		new Date(),
	);
	for (let attempt = 0; attempt < 20; attempt++) {
		const name = attempt ? `${base}-${attempt + 1}.md` : `${base}.md`;
		try {
			await writeFile(join(directory, name), text, { encoding: "utf8", flag: "wx" });
			const path = `Library/Ideas/${name}`;
			const service = await getKnowledgeService(binding);
			await service.request("changed", { paths: [path] }).catch(() => {});
			invalidateKnowledgeUi();
			return { path };
		} catch (error) {
			if (optionalErrorCode(error) !== "EEXIST") throw error;
		}
	}
	throw new Error("Could not find a free file name for this idea");
}

/**
 * 记忆注入用：本项目 + 共享知识里与提问相关的条目（复用知识库索引与语义向量）。没有绑定 Vault 时返回空。
 */
export async function memoryRelatedKnowledge({ cwd = null, query = "", limit = 4 }: MemoryInput = {}) {
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) return [];
	const info = await projectAt(cwd);
	const service = await getKnowledgeService(binding);
	return withKnowledgeBinding(binding, () =>
		service.relatedForMemory({ query, project: info.project || "", limit: Math.max(1, Math.min(8, limit)) }),
	);
}

/**
 * 观察记忆沉淀为本项目知识库「记忆」分类下的笔记（Projects/<项目>/Memory/，type: memory）。
 * 只新建；附上按标题检索到的相关笔记链接，知识网络据此把记忆节点连到相关条目。
 */
export async function saveMemoryNote({ cwd, memory }: MemoryInput = {}) {
	if (!memory || typeof memory.title !== "string" || !memory.title.trim())
		throw new Error("Memory title is required");
	const binding = await readKnowledgeBinding({ fresh: true });
	if (!binding) throw new Error("No application knowledge Vault is bound");
	const info = await projectAt(cwd);
	const project = info.project || "shared";
	const service = await getKnowledgeService(binding);
	let related: string[] = [];
	await withKnowledgeBinding(binding, async () => {
		try {
			const found = await service.request("search", {
				query: memory.title.slice(0, 120),
				limit: 5,
				project: info.project || "",
			});
			related = (found.hits || []).map((hit) => hit.path).filter((path) => !/\/Memory\//.test(path));
		} catch {
			related = [];
		}
	});
	const directory = join(binding.vault, "Projects", project, "Memory");
	await mkdir(directory, { recursive: true });
	const base = memoryNoteSlug(memory);
	const text = memoryNoteMarkdown(memory, related);
	for (let attempt = 0; attempt < 20; attempt++) {
		const name = attempt ? `${base}-${attempt + 1}.md` : `${base}.md`;
		try {
			await writeFile(join(directory, name), text, { encoding: "utf8", flag: "wx" });
			const path = `Projects/${project}/Memory/${name}`;
			await service.request("changed", { paths: [path] }).catch(() => {});
			invalidateKnowledgeUi();
			return { path };
		} catch (error) {
			if (optionalErrorCode(error) !== "EEXIST") throw error;
		}
	}
	throw new Error("Could not find a free file name for this memory");
}
