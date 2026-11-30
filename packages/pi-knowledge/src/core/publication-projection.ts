// Message shapes and pure projection helpers moved verbatim out of publication.ts.
import { createHash } from "node:crypto";
import type { MetacognitiveEvaluation } from "./metacognitive-policy-types.js";
import type { PublicationVerification } from "./publication-policy.js";
import { diagnosticText } from "./runtime-host.js";
import type { createKnowledgeUi } from "./ui-state.js";

export interface PublicationBlock {
	type: string;
	text?: string;
}
export interface PublicationProof {
	version: number;
	id: string;
	status: string;
	contentHash: string;
	[key: string]: unknown;
}
/** An SDK assistant (or other role) message; only these fields are read here. */
export interface PublicationMessage {
	role: string;
	content: PublicationBlock[];
	stopReason?: string;
	errorMessage?: unknown;
	diagnostics?: { type: unknown; timestamp?: unknown; error?: { message?: unknown } }[];
	knowledgePublication?: PublicationProof;
	timestamp?: unknown;
	api?: unknown;
	provider?: unknown;
	model?: unknown;
	responseId?: unknown;
}
export type SealedMessage = PublicationMessage & { knowledgePublication: PublicationProof };
type MessageEventType = "message_start" | "message_update" | "message_end" | "turn_end";
type OtherEventType = "agent_start" | "turn_start" | "tool_execution_start" | "tool_execution_end";
export type PublicationEvent =
	| { type: "agent_end"; messages: PublicationMessage[]; [key: string]: unknown }
	| { type: MessageEventType; message?: PublicationMessage; [key: string]: unknown }
	| { type: OtherEventType; [key: string]: unknown };
/** What projection hands back: the event unchanged, with a projected message, or null. */
export type ProjectedEvent = {
	type: string;
	message?: PublicationMessage;
	messages?: PublicationMessage[];
	[key: string]: unknown;
} | null;
export interface PublicationContext {
	sessionManager?: { getSessionId?: () => string | null | undefined };
	sessionId?: string | null;
	cwd?: string;
	signal?: AbortSignal;
}
export type FlowContext = { sessionId: string };
export interface AnswerProof {
	status: string;
	warnings?: unknown;
	[key: string]: unknown;
}
export interface DeliveryReceipt {
	path: string;
	hash: string;
	[key: string]: unknown;
}
/** The prepared turn publication validates against; the knowledge service fits it. */
export interface PublicationTurn {
	ticket: string;
	query: string;
	service: {
		materializeCitations?(
			ticket: string,
			cwd: string | undefined,
			query: string,
			options: { refresh: boolean },
		): Promise<string[]>;
		validateAnswer(
			ticket: string,
			cwd: string | undefined,
			text: string,
			options: { deliveries: DeliveryReceipt[] },
		): Promise<AnswerProof>;
		check(ticket: string, cwd: string | undefined): Promise<unknown>;
		deliveryReceipt(
			ticket: string,
			cwd: string | undefined,
			path: string | undefined,
		): Promise<DeliveryReceipt>;
	};
}
export interface PublicationTaskRuntime {
	snapshot(): unknown;
	pause(code: string): void;
	render(): string;
	advanceStage?(): unknown;
	takeReport(): unknown;
}
export interface PublicationTaskFeedback {
	report(code: string, message: string, paths: string[]): unknown;
	facts(): unknown;
}
export interface PublicationReviewer {
	schedule?(input: { sessionId: string; snapshot: unknown; trigger: string }): unknown;
	getCached?(sessionId: string, snapshot: unknown): { findings?: unknown } | null | undefined;
	getFindings?(sessionId: string): unknown;
}
export interface ReviewerFinding {
	id?: unknown;
	severity?: unknown;
	handled?: unknown;
	[key: string]: unknown;
}
export interface PublicationSlot {
	proofs?: WeakSet<object>;
	projectEvent?: (event: PublicationEvent) => unknown;
	projectSnapshot?: (messages: PublicationMessage[], persisted?: unknown[]) => unknown;
}
export interface PublicationRuntime {
	scheduler?: unknown;
	knowledge?: { publication?: PublicationSlot; reviewer?: PublicationReviewer | null };
}
export interface SetupResult {
	state?: string;
	scope?: string;
	vault?: string;
	project?: string | null;
	profile?: unknown;
	depositMode?: unknown;
	subagentMcpPolicy?: unknown;
	vaultId?: string;
	bindingRevision?: number;
}
export type SetupReceipt = Omit<SetupResult, "state" | "scope"> & { checkCurrent?: () => Promise<unknown> };
export type PublicationUi = Pick<
	ReturnType<typeof createKnowledgeUi>,
	"publicationKnowledgeFlow" | "updateKnowledgeFlow"
>;
export type PublicationState = {
	proofs: WeakSet<object>;
	projectEvent: (event: PublicationEvent) => unknown;
	projectSnapshot: (messages: PublicationMessage[], persisted?: unknown[]) => unknown;
};
export interface PublicationPi {
	on(
		event: "context",
		handler: (event: { messages: PublicationMessage[] }) => Promise<{ messages: PublicationMessage[] }>,
	): void;
}
/** Hosts and the extension hand these ports over untyped; publication narrows them once. */
export interface AnswerPublicationOptions {
	runtime?: unknown;
	getCurrent: (ctx: PublicationContext) => unknown;
	evidenceOnly?: boolean;
	getDeliveryFooter?: ((ctx: FlowContext) => unknown) | null;
	getTaskFeedback?: (() => unknown) | null;
	getTaskRuntime?: (() => unknown) | null;
	getMetacognition?: ((ctx: FlowContext, current: PublicationTurn) => unknown) | null;
	maxToolRounds?: number;
}
/** Fields a thrown publication check may carry; other thrown values read them as absent. */
export interface PublicationErrorFields {
	code?: string;
	metacognition?: { failures?: unknown } | MetacognitiveEvaluation;
	verified?: PublicationVerification;
}

/** Thrown values are read structurally exactly as the untyped code did (every read uses `?.`). */
export const asPublicationError = (error: unknown) => error as PublicationErrorFields | undefined;

export const publicationHash = (content: unknown) =>
	createHash("sha256")
		.update(JSON.stringify(content ?? []))
		.digest("hex");
// Private provider replay only: publication authority still requires this
// session's WeakSet proof. Host projections may remove that domain proof.
export const protocolKey = (message: PublicationMessage) =>
	publicationHash({
		timestamp: message.timestamp,
		api: message.api,
		provider: message.provider,
		model: message.model,
		responseId: message.responseId,
		calls: message.content.filter((block) => block.type === "toolCall"),
	});
export function sanitizeError(text: unknown) {
	return diagnosticText(text, 4096).trim();
}
// The SDK reports a user stop as stopReason="error" for an in-flight request.
// Keep this in the publication boundary so an ordinary cancellation cannot be
// replaced with a misleading knowledge-check failure notice.
export function isUserAbortError(message: PublicationMessage | null | undefined) {
	return /was aborted|request aborted/i.test(String(message?.errorMessage || ""));
}
export function base(message: PublicationMessage, content: PublicationBlock[]): PublicationMessage {
	// Preserve the official SDK envelope, including provider metadata and usage.
	// Only answer content and the provider error text belong to this projection.
	const { errorMessage: originalError, diagnostics, ...metadata } = message;
	const errorMessage =
		message.stopReason === "error" && typeof originalError === "string" ? sanitizeError(originalError) : "";
	return {
		...metadata,
		content,
		// Diagnostics do not control provider replay. Keep only safe error text;
		// arbitrary details and stacks must not enter public/persisted history.
		...(diagnostics
			? {
					diagnostics: diagnostics.map(({ type, timestamp, error }) => ({
						type: sanitizeError(type),
						timestamp,
						...(error ? { error: { message: sanitizeError(error.message) } } : {}),
					})),
				}
			: {}),
		...(errorMessage ? { errorMessage } : {}),
	};
}
export function inplace<T extends object>(target: T, source: object) {
	for (const name of Object.keys(target)) delete target[name as keyof T];
	Object.assign(target, source);
	return target;
}
/**
 * Evidence a failed check had already verified before it raised an advisory.
 * Only plain verification metadata is forwarded; never error text or stack data.
 */
export function verifiedEvidence(error: unknown) {
	const verified = asPublicationError(error)?.verified;
	if (!verified || typeof verified !== "object") return {};
	const { sources, deliveries, ...rest } = verified;
	return {
		...rest,
		sources: Array.isArray(sources) ? sources : [],
		deliveries: Array.isArray(deliveries) ? deliveries : [],
	};
}
export const toolLimitKind = (toolRounds: number, maxToolRounds: number, bytes: number) =>
	toolRounds > maxToolRounds
		? "tool-round-limit"
		: bytes > 4 * 1024 * 1024
			? "protocol-byte-limit"
			: "protocol-entry-limit";
export const setupCompleteText = (done: SetupReceipt) =>
	[
		"知识库初始化已完成。",
		`当前知识库：${done.vault}`,
		`作用范围：整个 Drone；当前项目：${done.project || "尚未创建项目分区"}。`,
		"知识库已按当前设置启用；协作者只会访问本次任务允许的资料。",
		"已保存绑定并创建缺失的导航和模板，未搬迁或删除已有笔记。",
		"这只是初始化完成，不代表论文已经下载、知识已经整理或原始 MCP 已连接。",
		"接下来可以要求检索或下载资料；论文应交付主要观点与方法，软件应交付版本对应的命令、参数与示例。",
	].join("\n\n");
/**
 * preflight dereferenced a missing turn and the resulting TypeError was classified as
 * "check-failed" (its text matches none of knowledgeFailure's patterns); this keeps that.
 */
export function requireTurn(turn: PublicationTurn | null | undefined): PublicationTurn {
	if (!turn) throw new TypeError("Knowledge turn is unavailable");
	return turn;
}
