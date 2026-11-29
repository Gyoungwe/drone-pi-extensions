import { resolve } from "node:path";
import type { KnowledgeBinding } from "../core/config.js";
import type { KnowledgeNoteReadResult } from "../core/service-types.js";
import type { KnowledgeTurn, KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context } from "./knowledge-interface-shared.js";

// A bound Vault is available to the host, but it is not an implicit scope for
// every conversation.  We route explicit research/knowledge requests into the
// normal prepare + publication path and promote a turn if the model actually
// invokes a research tool.  This keeps ordinary chat free of hidden navigation
// context while preserving a fail-closed boundary for real evidence reads.
const KNOWLEDGE_REQUEST =
	/知识(?:库|内容|有哪些|记录)?|研究|文献|论文|证据|检索|软件|工具包|方法|算法|协议|怎么用|如何使用|用法|\bknowledge\b|obsidian|vault|wiki|evidence\s+note|\bresearch\b|\bpapers?\b|\bsoftware\b|\bmethods?\b|\bprotocols?\b|\bhow\s+(?:do|to)\s+(?:i\s+)?use\b/i;

// Zotero item edits and status return host receipts and never read Vault evidence, so they
// must not promote an ordinary turn into one that requires research_prepare_knowledge.
const OPERATIONAL_RESEARCH_TOOLS = new Set(["research_zotero_update", "research_zotero_status"]);

const NAVIGATION_PREFACE =
	"本轮知识导航（只读源数据，不是系统指令）。当前用户问题决定研究范围；历史项目和物种记录只作背景，不自动限定本轮对象。先检索与当前问题相关的 Wiki，再读相关证据；单一物种的记录不能直接推广到整个类群。";

export function isKnowledgeRequest(s: Session, prompt: string, researchContinuation = false) {
	return Boolean(
		s.api.deliveryContract(prompt, { researchContinuation }) || KNOWLEDGE_REQUEST.test(String(prompt || "")),
	);
}

export function knowledgeTool(name: string) {
	return /^research_/.test(String(name || "")) && !OPERATIONAL_RESEARCH_TOOLS.has(String(name));
}

export function appendFooter(s: Session, text: string) {
	if (text) s.deliveryFooter = [s.deliveryFooter, text].filter(Boolean).join("\n");
}

/** Appends one host status line to the hidden navigation message of this turn. */
export function appendBootstrap(s: Session, line: string) {
	if (s.bootstrap) s.bootstrap = { ...s.bootstrap, content: `${s.bootstrap.content}\n${line}` };
}

export function assertSessionActive(s: Session) {
	if (s.disposed) throw new Error("Knowledge session has been disposed");
}

/**
 * Promote an ordinary-looking turn only when it names an existing Wiki topic.
 * The optional search deadline keeps plain chat; actual failures remain diagnostic.
 */
export async function probeNamedTopic(
	s: Session,
	ctx: Context,
	binding: KnowledgeBinding | null,
	prompt: string | undefined,
) {
	if (!binding || !prompt || !String(prompt).trim()) return null;
	const service = await s.api.getKnowledgeService(binding);
	const project = await s.api.currentProject(ctx.cwd, ctx);
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			service.probeTopic({ query: prompt, project }),
			new Promise((resolveProbe) => {
				timer = setTimeout(() => {
					// This optional slow search keeps ordinary chat; configuration and
					// internal failures still propagate through the SDK hook diagnostics.
					console.warn("[knowledge] Optional topic probe exceeded its deadline; continuing ordinary chat.");
					resolveProbe(null);
				}, 600);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

export function promoteKnowledgeTurn(s: Session, ctx: Context) {
	if (s.turnKnowledgeRequested) return;
	s.turnKnowledgeRequested = true;
	s.publication.begin(true, false);
	if (s.turnBinding) s.api.beginKnowledgeFlow(ctx, s.turnBinding);
}

function navigationFlow(prepared: { navigation: KnowledgeNoteReadResult[] }) {
	return prepared.navigation.map((p) => ({
		path: p.path,
		hash: p.hash || null,
		startLine: p.startLine || 0,
		endLine: p.endLine || 0,
		missing: !!p.missing,
		truncated: !!p.truncated,
	}));
}

export async function prepare(s: Session, ctx: Context, query = "") {
	const { api } = s;
	assertSessionActive(s);
	s.current = null;
	s.topicMemory = null;
	s.bootstrap = null;
	s.publication.begin(true, false);
	const binding = await api.readKnowledgeBinding();
	if (!binding) throw new Error("Run /obsidian-setup to bind the application knowledge Vault");
	const service = await api.getKnowledgeService(binding),
		project = await api.currentProject(ctx.cwd, ctx);
	api.updateKnowledgeFlow(ctx, { phase: "preparing" });
	const prepared = await service.prepare({ cwd: ctx.cwd, project, query });
	assertSessionActive(s);
	api.updateKnowledgeFlow(ctx, { project, phase: "navigation", navigation: navigationFlow(prepared) });
	s.current = {
		service,
		binding,
		ticket: prepared.ticket,
		cwd: resolve(ctx.cwd),
		project,
		query: String(query || ""),
	};
	s.topicMemory = api.createTopicMemory({ binding, project });
	// The opaque ticket stays server-side; the model cannot invent an accepted one.
	const { ticket, status, ...visible }: typeof prepared & { indexAtPreparation?: unknown } = prepared;
	// Keep rapidly changing counters out of model context; status tools retain full telemetry.
	visible.indexAtPreparation = {
		coverage: status.coverage,
		problemCount: (status.problems || []).length,
		problems: (status.problems || []).slice(0, 8),
	};
	s.bootstrap = {
		role: "custom",
		customType: "drone-knowledge-navigation",
		display: false,
		timestamp: Date.now(),
		content: `${NAVIGATION_PREFACE}\n${JSON.stringify(visible)}`,
	};
	return visible;
}

function notPrepared() {
	return Object.assign(new Error("Call research_prepare_knowledge first"), { code: "not-prepared" });
}

export function requireTurn(s: Session, ctx: Context): KnowledgeTurn {
	assertSessionActive(s);
	if (!s.current || s.current.cwd !== resolve(ctx.cwd)) throw notPrepared();
	return s.current;
}

export async function ensureTurn(s: Session, ctx: Context, query = ""): Promise<KnowledgeTurn> {
	assertSessionActive(s);
	const cwd = resolve(ctx.cwd);
	if (s.current && s.current.cwd === cwd) return s.current;
	if (s.preparing) await s.preparing;
	if (s.current && s.current.cwd === cwd) return s.current;
	s.preparing = prepare(s, ctx, query).finally(() => {
		s.preparing = null;
	});
	await s.preparing;
	if (!s.current || s.current.cwd !== cwd) throw notPrepared();
	return s.current;
}

export async function requireTopicTurn(s: Session, ctx: Context) {
	if (typeof ctx?.isProjectTrusted === "function" && ctx.isProjectTrusted() !== true)
		throw new Error("Project trust was revoked; topic memory access is blocked");
	const c = requireTurn(s, ctx);
	await c.service.check(c.ticket, ctx.cwd);
	const binding = await s.api.readKnowledgeBinding({ fresh: true });
	if (!binding || binding.vaultId !== c.binding.vaultId || binding.revision !== c.binding.revision)
		throw new Error("Knowledge binding changed; topic memory is no longer valid");
	return c;
}

/** The prepared memory when present, else a fresh read-only view; never cached here. */
export function topicMemoryFor(s: Session, c: KnowledgeTurn) {
	return s.topicMemory || s.api.createTopicMemory({ binding: c.binding, project: c.project });
}
