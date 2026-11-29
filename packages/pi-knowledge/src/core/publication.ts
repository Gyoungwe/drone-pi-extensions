import { randomUUID } from "node:crypto";
import type { KnowledgeConfigApi } from "./config.js";
import * as compatibilityConfig from "./config.js";
import { evaluateMetacognitivePublication } from "./metacognitive-policy.js";
import {
	advisoryLine,
	advisoryNotice,
	knowledgeFailure,
	publicationNotices as notices,
	publicationNotice,
} from "./publication-policy.js";
import {
	type AnswerProof,
	type AnswerPublicationOptions,
	asPublicationError,
	base,
	type DeliveryReceipt,
	type FlowContext,
	inplace,
	isUserAbortError,
	type ProjectedEvent,
	type PublicationBlock,
	type PublicationContext,
	type PublicationEvent,
	type PublicationMessage,
	type PublicationPi,
	type PublicationReviewer,
	type PublicationRuntime,
	type PublicationSlot,
	type PublicationState,
	type PublicationTaskFeedback,
	type PublicationTaskRuntime,
	type PublicationTurn,
	type PublicationUi,
	protocolKey,
	publicationHash,
	requireTurn,
	type SealedMessage,
	type SetupReceipt,
	type SetupResult,
	setupCompleteText,
	toolLimitKind,
	verifiedEvidence,
} from "./publication-projection.js";
import * as compatibilityReviewPolicy from "./review-policy.js";
import { advisoryCodes } from "./review-policy.js";
import { runtimeSlot } from "./runtime-host.js";

export { advisoryLine, advisoryNotice, knowledgeFailure };

import type { PluginRuntimeContext } from "@gyoungwe/plugin-api/runtime";
import type { createKnowledgeUi } from "./ui-state.js";
import * as compatibilityUi from "./ui-state.js";

interface PublicationPorts {
	available(): boolean;
	registerFinalizer(pi: any, handler: (event: any, context: any) => Promise<any>): void;
	persisted(message: any, saved: any[]): boolean;
}

function createPublicationApi(
	ui: PublicationUi,
	reviewPolicy: Pick<typeof compatibilityReviewPolicy, "readReviewMode">,
	ports: PublicationPorts,
	createState: (create: () => PublicationState) => PublicationState,
	signal: AbortSignal | null = null,
) {
	const { publicationKnowledgeFlow, updateKnowledgeFlow } = ui;
	const { readReviewMode } = reviewPolicy;
	const state = createState(() => ({
		proofs: new WeakSet(),
		projectEvent: projectKnowledgeEvent,
		projectSnapshot: projectKnowledgeSnapshot,
	}));
	const FIELD = "knowledgePublication" as const;
	function seal(
		message: PublicationMessage,
		content: PublicationBlock[],
		detail: { status: string; [key: string]: unknown },
	): SealedMessage {
		signal?.throwIfAborted();
		const proof = { version: 1, id: randomUUID(), ...detail, contentHash: publicationHash(content) };
		state.proofs.add(proof);
		return { ...base(message, content), [FIELD]: proof };
	}
	function blocked(
		message: PublicationMessage,
		code = "check-failed",
		turnId: string | null = null,
		operational: string | null = null,
		paths: string[] = [],
		extra: Record<string, unknown> | null = null,
	) {
		return seal(
			message,
			[
				{
					type: "text",
					text:
						operational ||
						(code === "interrupted" ? notices.interrupted : `【知识库检查未通过】${publicationNotice(code)}`),
				},
			],
			{
				status: "blocked",
				reason: code,
				turnId,
				...(paths.length ? { paths } : {}),
				...(extra && typeof extra === "object" ? extra : {}),
				scientificallyVerified: false,
			},
		);
	}
	function isSealed(message: PublicationMessage, restore = false) {
		const proof = message?.[FIELD];
		return (
			proof?.version === 1 &&
			(state.proofs.has(proof) || restore) &&
			[
				"released",
				"no-hits",
				"blocked",
				"tool-only",
				"unconfigured",
				"evidence-only",
				"setup-complete",
				"operational",
			].includes(proof.status) &&
			proof.contentHash === publicationHash(message.content)
		);
	}
	function projectUnsealed(message: PublicationMessage) {
		if (message.stopReason === "error" && !isUserAbortError(message))
			return seal(message, [], { status: "blocked", reason: "model-error", scientificallyVerified: false });
		if (["aborted", "length", "pending"].includes(message.stopReason ?? "") || isUserAbortError(message))
			return blocked(message, "interrupted");
		return blocked(message);
	}
	function projectKnowledgeEvent(event: PublicationEvent): ProjectedEvent {
		signal?.throwIfAborted();
		if (!ports.available()) return event;
		if (event.type === "message_update") return null; // no draft text/thinking/partial snapshots cross the delivery boundary
		if (event.type === "message_start" && event.message?.role === "assistant")
			return { ...event, message: base(event.message, []) };
		if (event.type === "message_end" && event.message?.role === "assistant") {
			if (!isSealed(event.message)) inplace(event.message, projectUnsealed(event.message)); // runs before SDK persistence
			return event;
		}
		if (event.type === "turn_end" && event.message?.role === "assistant")
			return { ...event, message: isSealed(event.message) ? event.message : projectUnsealed(event.message) };
		if (event.type === "agent_end")
			return {
				...event,
				messages: event.messages.map((m) =>
					m.role === "assistant" && !isSealed(m) ? projectUnsealed(m) : m,
				),
			};
		return event;
	}
	function projectKnowledgeSnapshot(messages: PublicationMessage[], persisted: unknown[] = []) {
		signal?.throwIfAborted();
		if (!ports.available()) return messages;

		return messages.map((m) => {
			if (m.role !== "assistant" || isSealed(m)) return m;
			const saved = ports.persisted(m, persisted);
			if (saved && (!m[FIELD] || isSealed(m, true))) return m; // legacy history is not retroactively certified
			return projectUnsealed(m);
		});
	}
	function registerAnswerPublication(
		pi: unknown,
		{
			runtime = null,
			getCurrent,
			evidenceOnly = false,
			getDeliveryFooter = null,
			getTaskFeedback = null,
			getTaskRuntime = null,
			getMetacognition = null,
			maxToolRounds = 24,
		}: AnswerPublicationOptions,
	) {
		// The host passes the prepared turn, task runtime and task feedback as opaque values.
		const currentFor = (ctx: PublicationContext) => getCurrent(ctx) as PublicationTurn | null | undefined;
		const taskRuntime = () => getTaskRuntime?.() as PublicationTaskRuntime | null | undefined;
		const taskFeedback = () => getTaskFeedback?.() as PublicationTaskFeedback | null | undefined;
		const attachRuntime = (value: unknown) => {
			if (!value || typeof value !== "object") return false;
			const next = value as PublicationRuntime; // host runtime bridge, checked field by field
			if (!next.scheduler || !next.knowledge) return false;
			const slot: PublicationSlot = next.knowledge.publication || {};
			slot.proofs ??= new WeakSet();
			// The publication instance owns its proof set and its knowledge-service
			// turn state.  Keep these callbacks bound to that instance instead of
			// switching the whole extension into the host runtime: doing so would
			// create a second service/UI state and detach validation from the turn
			// that prepared it.  The host runtime still receives an explicit bridge;
			// no process-global mutable handoff is needed.
			slot.projectEvent = (event: PublicationEvent) => projectKnowledgeEvent(event);
			slot.projectSnapshot = (messages: PublicationMessage[], persisted?: unknown[]) =>
				projectKnowledgeSnapshot(messages, persisted);
			next.knowledge.publication = slot;
			attachReviewer(next.knowledge.reviewer);
			return true;
		};
		let reviewer: PublicationReviewer | null = null;
		const attachReviewer = (value: unknown) => {
			if (!value || typeof value !== "object") return false;
			const next = value as PublicationReviewer; // host reviewer, `schedule` checked below
			if (typeof next.schedule !== "function") return false;
			reviewer = next;
			return true;
		};
		const sessionIdFor = (ctx: PublicationContext | null | undefined) =>
			ctx?.sessionManager?.getSessionId?.() || ctx?.sessionId || "";
		const scheduleReview = (ctx: PublicationContext, snapshot: unknown, trigger: string) => {
			if (!reviewer || !sessionIdFor(ctx)) return;
			try {
				// attachReviewer only stores reviewers whose `schedule` is a function.
				reviewer.schedule?.({ sessionId: sessionIdFor(ctx), snapshot, trigger });
			} catch {
				/* Background review is advisory and never changes publication behavior. */
			}
		};
		if (runtime) attachRuntime(runtime);
		let turnId: string | null = null,
			required = true,
			started = false,
			protocolBytes = 0,
			toolRounds = 0,
			setupReceipt: SetupReceipt | null = null;
		const protocol = new Map<string, PublicationBlock[]>(),
			deliveries = new Map<string, DeliveryReceipt>();
		// A nonblocking advisory must not hide host-generated delivery notices
		// (saved artifacts, pending Wiki candidates) from the published answer.
		const advisoryFooter = (ctx: FlowContext) => {
			const footer = typeof getDeliveryFooter === "function" ? getDeliveryFooter(ctx) : null;
			return footer ? [{ type: "text", text: `\n\n${String(footer).slice(0, 2000)}` }] : [];
		};
		const failure = (message: PublicationMessage, error: unknown) => {
			const info = knowledgeFailure(error);
			const metacognitive = asPublicationError(error)?.metacognition;
			const metacognitiveReport =
				metacognitive && Array.isArray(metacognitive.failures) && metacognitive.failures.length
					? metacognitive.failures
							.slice(0, 8)
							.map(
								(item: { detail?: unknown; code?: unknown }) =>
									`- ${String(item.detail || item.code).slice(0, 600)}`,
							)
							.join("\n")
					: "";
			const task = taskRuntime();
			if (task?.snapshot()) task.pause(info.code);
			const report = task?.snapshot()
				? `${task.render()}\n\n研究说明暂未展示：${info.message}`
				: taskFeedback()?.report(info.code, info.message, info.paths);
			return blocked(
				message,
				info.code,
				turnId,
				[report, metacognitiveReport].filter(Boolean).join("\n\n") || null,
				info.paths,
				metacognitive ? { metacognition: metacognitive } : null,
			);
		};
		const evaluateMetacognition = async (ctx: FlowContext, current: PublicationTurn, text: string) => {
			if (typeof getMetacognition !== "function") return null;
			let snapshot: unknown;
			try {
				snapshot = await getMetacognition(ctx, current);
			} catch {
				throw Object.assign(new Error("Metacognitive host snapshot unavailable"), {
					code: "metacognitive-inconsistency",
					metacognition: {
						ok: false,
						findings: [],
						failures: [
							{
								code: "metacognition-invalid",
								subject: "host-snapshot",
								detail: "Host metacognitive snapshot could not be read",
							},
						],
					},
				});
			}
			if (snapshot == null) return null;
			const evaluation = evaluateMetacognitivePublication(text, snapshot);
			if (!evaluation.ok)
				throw Object.assign(new Error("Metacognitive publication checks failed"), {
					code: evaluation.failures.some((failure) => failure.code === "artifact-pending-review")
						? "artifact-pending-review"
						: "metacognitive-inconsistency",
					paths: evaluation.failures
						.map((item) => item.path)
						.filter(Boolean)
						.slice(0, 6),
					metacognition: evaluation,
					verified: { metacognition: evaluation },
				});
			return evaluation;
		};
		// Keep signed model protocol blocks unchanged in live provider context, not in public history.
		(pi as PublicationPi).on("context", async (event) => ({
			messages: event.messages.map((message) => {
				if (message.role !== "assistant") return message;
				const original = protocol.get(protocolKey(message));
				return original ? { ...message, content: original } : message;
			}),
		}));
		const handleMessageEnd = async (event: { message: PublicationMessage }, ctx: PublicationContext) => {
			const message = event.message;
			if (message.role !== "assistant") return;
			// Session replacement invalidates ctx. Keep only plain values across awaits;
			// all publication work below is bound to this session id and cwd snapshot.
			const sessionId = sessionIdFor(ctx);
			const cwd = ctx?.cwd;
			const signal = ctx?.signal;
			const flowCtx = { sessionId };
			const report = async (message: SealedMessage) => {
				if (message[FIELD]?.status !== "tool-only" && message[FIELD]?.reason !== "model-error")
					await publicationKnowledgeFlow(flowCtx, message[FIELD]);
				return { message };
			};
			const blocks = Array.isArray(message.content) ? message.content : [];
			const tools = blocks.filter((b: PublicationBlock) => b.type === "toolCall");
			if (tools.length) {
				toolRounds += 1;
				if (toolRounds > maxToolRounds && (await taskRuntime()?.advanceStage?.())) toolRounds = 1;
				const bytes = Buffer.byteLength(JSON.stringify(blocks), "utf8");
				// 熔断：软预算（tool-budget 的 read/search 上限）只是建议，弱模型会无视并空转。
				// 这里在本轮工具轮次超过硬上限（或字节/条数兜底）时强制结束本轮——早于旧的 64 轮/4MB，
				// 把「转几分钟还不作答」压到 ~1 分钟，并给出可操作提示而非「知识库检查未通过」。
				if (toolRounds > maxToolRounds || protocolBytes + bytes > 4 * 1024 * 1024 || protocol.size >= 64) {
					const limit = toolLimitKind(toolRounds, maxToolRounds, protocolBytes + bytes);
					const task = taskRuntime();
					task?.pause(limit);
					const reportText = [notices["tool-loop-stopped"], task?.snapshot() ? task.render() : null]
						.filter(Boolean)
						.join("\n\n");
					const denied = blocked(message, "tool-loop-stopped", turnId, reportText);
					denied[FIELD].limit = {
						kind: limit,
						toolRounds,
						maxToolRounds,
						protocolBytes,
						entries: protocol.size,
					};
					denied.stopReason = "stop";
					return report(denied);
				}
				const safe = seal(message, tools, { status: "tool-only", turnId, scientificallyVerified: false });
				protocol.set(protocolKey(message), structuredClone(blocks));
				protocolBytes += bytes;
				return report(safe);
			}
			if (message.stopReason === "error" && !isUserAbortError(message))
				return report(
					seal(message, [], {
						status: "blocked",
						reason: "model-error",
						turnId,
						scientificallyVerified: false,
					}),
				);
			if (
				["aborted", "length", "pending"].includes(message.stopReason ?? "") ||
				signal?.aborted ||
				isUserAbortError(message)
			)
				return report(failure(message, { code: "interrupted" }));
			const content = blocks.filter((b: PublicationBlock) => b.type === "text");
			// A status query must not replace the model's explanation with a stale host snapshot.
			// Drain legacy requests, but never use them to bypass the normal publication/evidence checks.
			if (!evidenceOnly) await taskRuntime()?.takeReport();
			// Only the controlled setup writer can set this receipt. Never whitelist model-written claims.
			if (setupReceipt) {
				const done = setupReceipt;
				setupReceipt = null;
				try {
					await done.checkCurrent?.();
				} catch {
					return report(blocked(message, "binding-changed", turnId));
				}
				return report(
					seal(
						message,
						[
							{
								type: "text",
								text: setupCompleteText(done),
							},
						],
						{
							status: "setup-complete",
							turnId,
							vaultId: done.vaultId,
							bindingRevision: done.bindingRevision,
							scientificallyVerified: false,
						},
					),
				);
			}
			if (!content.some((block) => block.text?.trim()))
				return report(failure(message, { code: "empty-answer" }));
			if (evidenceOnly)
				return {
					message: seal(
						message,
						[
							{ type: "text", text: "【尚未核实的补充材料】以下内容不是主会话已确认的最终结论。\n\n" },
							...content,
						],
						{ status: "evidence-only", turnId, scientificallyVerified: false },
					),
				};
			if (!started) return report(blocked(message, "not-prepared", turnId));
			if (!required)
				return report(
					seal(message, content, { status: "unconfigured", turnId, scientificallyVerified: false }),
				);
			const text = content.map((b) => b.text).join("\n");
			if (Buffer.byteLength(text, "utf8") > 128 * 1024)
				return report(blocked(message, "answer-too-large", turnId));
			updateKnowledgeFlow(flowCtx, { phase: "checking" });
			let currentTurn: PublicationTurn | null | undefined;
			try {
				const c = currentFor(ctx);
				currentTurn = c;
				if (!c) throw Object.assign(new Error("not prepared"), { code: "not-prepared" });
				let publishText = text;
				let publishContent = content;
				const attachMaterializedCitations = async (refresh = false) => {
					if (typeof c.service.materializeCitations !== "function") return;
					const paths = await c.service.materializeCitations(c.ticket, cwd, c.query, { refresh });
					if (!paths.length || /\[\[[^\]]+\]\]/.test(publishText)) return;
					const suffix = `\n\n依据：${paths.map((path) => `[[${path.replace(/\.md$/i, "")}]]`).join(" ")}`;
					publishText = `${publishText}${suffix}`;
					publishContent = publishContent.map((block, index) =>
						block.type === "text" && index === publishContent.length - 1
							? { ...block, text: `${block.text}${suffix}` }
							: block,
					);
				};
				const validateWithTimeout = async () => {
					let timer: ReturnType<typeof setTimeout> | undefined;
					try {
						return await Promise.race([
							c.service.validateAnswer(c.ticket, cwd, publishText, {
								deliveries: [...deliveries.values()],
							}),
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(Object.assign(new Error("check timeout"), { code: "check-timeout" })),
									5000,
								);
							}),
						]);
					} finally {
						if (timer) clearTimeout(timer);
					}
				};
				const automatic = (await readReviewMode()) === "automatic";
				if (!automatic) await attachMaterializedCitations();
				let proof: AnswerProof;
				try {
					proof = await validateWithTimeout();
				} catch (error) {
					const code = asPublicationError(error)?.code ?? "";
					if (automatic || !["coverage-incomplete", "search-stale"].includes(code)) throw error;
					// A late watcher event can invalidate an otherwise current search. Refresh exactly once;
					// strict validation still decides whether the answer is publishable.
					await attachMaterializedCitations(true);
					proof = await validateWithTimeout();
				}
				if (signal?.aborted) return report(failure(message, { code: "interrupted" }));
				const metacognitive = await evaluateMetacognition(flowCtx, c, publishText);
				const warnings = [
					...(Array.isArray(proof.warnings) ? proof.warnings : []),
					...(metacognitive?.warnings || []).map((warning) => ({
						code: warning.code,
						message: warning.detail,
					})),
				];
				let reviewerWarnings = [];
				if (reviewer && typeof getMetacognition === "function") {
					try {
						const reviewSnapshot = await getMetacognition(flowCtx, c);
						if (reviewSnapshot && typeof reviewSnapshot === "object") {
							const snapshot = { ...reviewSnapshot, body: publishText };
							const cached = reviewer.getCached?.(sessionId, snapshot);
							const prior = reviewer.getFindings?.(sessionId);
							reviewerWarnings = [
								...(Array.isArray(cached?.findings) ? cached.findings : []),
								...(Array.isArray(prior) ? prior : []),
							].filter(
								(finding, index, all) =>
									finding.severity === "high" &&
									!finding.handled &&
									all.findIndex((item) => item.id === finding.id) === index,
							);
							scheduleReview(flowCtx, snapshot, "publication-projection");
						}
					} catch {
						/* A reviewer snapshot is optional and cannot weaken the publication gate. */
					}
				}
				const published =
					proof.status === "no-hits"
						? [
								{
									type: "text",
									text: "【知识库没有找到匹配内容】本轮查询未找到匹配条目；下文不是基于本库证据的结论，也不表示全库不存在相关知识。\n\n",
								},
								...publishContent,
							]
						: publishContent;
				const footer = typeof getDeliveryFooter === "function" ? getDeliveryFooter(flowCtx) : null;
				const visible = footer
					? [...published, { type: "text", text: `\n\n${String(footer).slice(0, 2000)}` }]
					: published;
				return report(
					seal(message, visible, {
						...proof,
						...(warnings.length ? { warnings } : {}),
						...(metacognitive ? { metacognition: metacognitive } : {}),
						...(reviewerWarnings.length ? { reviewerWarnings } : {}),
						status: proof.status === "ready" ? "released" : "no-hits",
						turnId,
					}),
				);
			} catch (error) {
				const info = knowledgeFailure(error);
				if ((await readReviewMode()) === "automatic" && advisoryCodes.has(info.code) && !signal?.aborted) {
					// not-prepared means no Vault evidence was read this turn, so there is no prepared
					// binding to re-check; requiring one made this advisory unreachable (check-failed).
					if (info.code !== "not-prepared")
						try {
							const current = currentTurn;
							if (!current) throw Object.assign(new Error("not prepared"), { code: "not-prepared" });
							await current.service.check(current.ticket, cwd);
						} catch (authorityError) {
							return report(failure(message, authorityError));
						}
					const advisoryContent =
						info.code === "citation-required"
							? []
							: [
									{
										type: "text",
										text: `\n\n【有提醒】${advisoryLine(info.code, asPublicationError(error))}`,
									},
								];
					return report(
						seal(message, [...content, ...advisoryContent, ...advisoryFooter(flowCtx)], {
							status: "released",
							reviewMode: "automatic",
							...verifiedEvidence(error),
							warnings: [info],
							turnId,
							scientificallyVerified: false,
						}),
					);
				}
				return report(failure(message, error));
			}
		};
		ports.registerFinalizer(pi, handleMessageEnd);
		return {
			attachRuntime,
			attachReviewer,
			async recordDelivery(ctx: PublicationContext, path: string | undefined) {
				const sessionId = sessionIdFor(ctx);
				const cwd = ctx?.cwd;
				const flowCtx = { sessionId };
				const c = currentFor(ctx);
				if (!c) return;
				const receipt = await c.service.deliveryReceipt(c.ticket, cwd, path);
				deliveries.set(receipt.path, receipt);
				scheduleReview(
					flowCtx,
					{
						enabled: true,
						deliverables: [{ id: receipt.path, path: receipt.path, sha256: receipt.hash }],
					},
					"deliverable-write",
				);
				while (deliveries.size > 12) deliveries.delete(deliveries.keys().next().value as string); // size > 12
			},
			async preflight(ctx: PublicationContext, text: unknown) {
				const sessionId = sessionIdFor(ctx);
				const cwd = ctx?.cwd;
				const flowCtx = { sessionId };
				let timer: ReturnType<typeof setTimeout> | undefined;
				try {
					if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 128 * 1024)
						throw { code: "answer-too-large" };
					const c = requireTurn(currentFor(ctx)),
						proof = await Promise.race([
							c.service.validateAnswer(c.ticket, cwd, text, { deliveries: [...deliveries.values()] }),
							new Promise<never>((_, reject) => {
								timer = setTimeout(() => reject({ code: "check-timeout" }), 5000);
							}),
						]);
					const metacognition = await evaluateMetacognition(flowCtx, c, text);
					if (reviewer && typeof getMetacognition === "function") {
						try {
							const snapshot = await getMetacognition(flowCtx, c);
							if (snapshot && typeof snapshot === "object")
								scheduleReview(flowCtx, { ...snapshot, body: text }, "publication-projection");
						} catch {
							/* Optional background reviewer snapshot. */
						}
					}
					return { ok: true, proof, ...(metacognition ? { metacognition } : {}) };
				} catch (error) {
					const info = knowledgeFailure(error);
					if ((await readReviewMode()) === "automatic" && advisoryCodes.has(info.code)) {
						if (info.code !== "not-prepared")
							try {
								const current = requireTurn(currentFor(ctx));
								await current.service.check(current.ticket, cwd);
							} catch {
								return {
									ok: false,
									code: "binding-changed",
									message: "Refresh the current knowledge binding before continuing.",
								};
							}
						return {
							ok: true,
							status: "warning",
							...verifiedEvidence(error),
							warnings: [info],
							scientificallyVerified: false,
							next: "Deliver the answer with its limitations. Do not repeat read/search/check solely to clear this advisory.",
						};
					}
					return {
						ok: false,
						...info,
						next: "For operational progress, call task_status and deliver its host receipt without unrelated citations. For scientific claims, read the listed evidence or repair the reported stage, then check again. Never retry a write merely because output was lost.",
						task: taskFeedback()?.facts(),
					};
				} finally {
					if (timer) clearTimeout(timer);
				}
			},
			recordSetup(result: SetupResult | null | undefined, checkCurrent: () => Promise<unknown>) {
				if (result?.state === "ready" && result.scope === "application")
					setupReceipt = {
						vault: result.vault,
						project: result.project,
						profile: result.profile,
						depositMode: result.depositMode,
						subagentMcpPolicy: result.subagentMcpPolicy,
						vaultId: result.vaultId,
						bindingRevision: result.bindingRevision,
						checkCurrent,
					};
			},
			begin(isRequired = true, newTurn = true) {
				started = true;
				required = isRequired;
				if (newTurn) {
					turnId = randomUUID();
					protocol.clear();
					deliveries.clear();
					protocolBytes = 0;
					toolRounds = 0;
					setupReceipt = null;
				}
			},
			invalidate() {
				started = false;
				required = true;
				turnId = null;
				protocol.clear();
				deliveries.clear();
				protocolBytes = 0;
				toolRounds = 0;
				setupReceipt = null;
			},
			async guidance() {
				return (await readReviewMode()) === "automatic"
					? "Answer the user's question directly. For a planning request, first provide a concise provisional framework with explicit assumptions, then deepen only the evidence needed. Cite scientific claims inline using exact [[path]] citations from research_read_knowledge results read this turn; a saved report link is a deliverable, not an evidence citation. Reuse successful read receipts instead of reading the same source through both generic read and research_read_knowledge. Do not invent citations or cite a source merely to clear a warning. Label suggested sample sizes as design heuristics, not universal statistical thresholds. Acknowledge uncertainty and save useful knowledge. Evidence quality reminders are nonblocking: do not run repeated read/search/check just to clear them. Never claim scientific verification. Host permission, binding, abort and spending limits still apply; human Wiki edits require confirmation."
					: "For execution progress in ANY task (analysis, code, environment, experiments, writing), use task_status; its host-generated report needs no research citations. Never add irrelevant sources to an operational report. Scientific host-checked answers need a current-turn search, reads of cited [[path]] sources, then research_check_answer. Public text must answer the user's question; do not lecture about Vault policy or evidence-gate stages. Use short set_status about the task, not product design. Show Me/run links are deliverables, not evidence.";
			},
		};
	}
	return { projectKnowledgeEvent, projectKnowledgeSnapshot, registerAnswerPublication };
}

/** 0.3 never reconstructs history authority from content hashes or timestamps. */
function localPublicationPorts(config: Pick<KnowledgeConfigApi, "knowledgeDirectory">): PublicationPorts {
	return {
		available: () => Boolean(config.knowledgeDirectory()),
		registerFinalizer: (pi, handler) => pi.on("message_end", handler),
		persisted: (message, saved) => saved.includes(message),
	};
}

/** Same publication algorithm, finalized only at the host's actual after-all-hooks boundary. */
export function createManagedKnowledgePublication(
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "publicationKnowledgeFlow" | "updateKnowledgeFlow">,
	reviewPolicy: Pick<typeof compatibilityReviewPolicy, "readReviewMode">,
	signal: AbortSignal,
) {
	let finalizer: ((event: any, context: any) => Promise<any>) | undefined;
	const publication = createPublicationApi(
		ui,
		reviewPolicy,
		{
			available: () => true,
			registerFinalizer(_pi, handler) {
				if (finalizer) throw new Error("Knowledge publication is already registered");
				finalizer = handler;
			},
			// Only the host's private SDK-origin courier can preserve this identity across IPC.
			// History display never enrolls a recovered proof in the live WeakSet.
			persisted: (message, saved) => saved.includes(message),
		},
		(create) => create(),
		signal,
	);
	return {
		...publication,
		projection: {
			async finalize(event: any, context: PluginRuntimeContext) {
				if (!finalizer) throw new Error("Knowledge publication has not been registered");
				const scope = context.scope;
				if (scope.kind !== "session") throw new Error("Knowledge publication requires its live session");
				context.signal.throwIfAborted();
				const result = await finalizer(event, {
					cwd: scope.workspaceDirectory,
					sessionManager: { getSessionId: () => scope.sessionId },
					signal: context.signal,
				});
				context.signal.throwIfAborted();
				return result?.message ? { ...event, message: result.message } : event;
			},
			event: (event: any, signal?: AbortSignal) => {
				signal?.throwIfAborted();
				return publication.projectKnowledgeEvent(event);
			},
			snapshot: (messages: any[], persisted: any[], signal?: AbortSignal) => {
				signal?.throwIfAborted();
				return publication.projectKnowledgeSnapshot(messages, persisted);
			},
		},
	};
}

/** Each native session adapter owns its proof identities and projections. */
export function createKnowledgePublication(
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "publicationKnowledgeFlow" | "updateKnowledgeFlow">,
	reviewPolicy: Pick<typeof compatibilityReviewPolicy, "readReviewMode">,
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory">,
	signal: AbortSignal,
) {
	return createPublicationApi(ui, reviewPolicy, localPublicationPorts(config), (create) => create(), signal);
}

// pi-knowledge 0.2 compatibility. Remove after all native/Desktop adapters
// use explicit owners and per-session publication instances in 0.3.
const compatibility = createPublicationApi(
	compatibilityUi,
	compatibilityReviewPolicy,
	localPublicationPorts(compatibilityConfig),
	(create) => runtimeSlot("knowledge", "publication", create),
);
export const { projectKnowledgeEvent, projectKnowledgeSnapshot, registerAnswerPublication } = compatibility;
