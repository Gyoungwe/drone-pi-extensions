import { randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveWriteRoots } from "./consent.js";
import { contextUi } from "./context-ui.js";
import { authorizeTaskRead, frozenCopy, readKnowledgeBinding, TOPICS } from "./host-topics.js";
import { readNativeSessionStorage } from "./native-storage.js";
import { TASK_STATUS_MESSAGE } from "./task-types.js";
import {
	registerWorkbenchAdapter,
	type WorkbenchAdapterOptions,
	type WorkbenchPorts,
} from "./workbench-adapter.js";
import { inspectTaskFile } from "./workbench-files.js";

const AUTO_CONTINUE = "pi-core.task-continue";
export type NativeTaskHost = ExtensionAPI;

const inspect: WorkbenchPorts["inspect"] = async (
	_ctx,
	cwd,
	path,
	expected,
	{ journal, readKnowledgeBinding, authorize },
) => {
	const binding = await readKnowledgeBinding();
	if (journal.snapshot()?.reason === "binding-changed")
		throw new Error("Knowledge binding changed; this task cannot inspect the new destination.");
	const declaredBinding = journal.snapshot()?.binding;
	if (
		declaredBinding !== undefined &&
		declaredBinding !== (binding ? `${binding.vaultId}:${binding.revision}` : null)
	)
		throw new Error("Knowledge binding changed; reconcile the original task scope first.");
	const vault = binding?.vault ? await realpath(binding.vault) : null;
	const requestedRoot = expected.rootKind || "workspace";
	if (requestedRoot === "vault" && !vault)
		throw new Error("Vault file acceptance requires a current knowledge binding.");
	const full = resolve(requestedRoot === "vault" && vault ? vault : cwd, path);
	const contains = (root: string) => {
		const rel = relative(root, full);
		return !!rel && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
	};
	if (requestedRoot === "vault" && vault && !contains(vault))
		throw new Error("Vault artifact must remain inside the bound Vault.");
	const approvedRoot = journal.readRoots().find(contains);
	const root = requestedRoot === "vault" && vault ? vault : approvedRoot || cwd;
	await authorize(cwd, full);
	if (approvedRoot && relative(approvedRoot, await realpath(approvedRoot)) !== "")
		throw new Error("Approved directory identity changed.");
	const rootKind = vault && contains(vault) ? "vault" : requestedRoot;
	const artifact = await inspectTaskFile(root, full, { ...expected, rootKind });
	const observedPath =
		rootKind === "vault" && vault
			? relative(vault, artifact.absolutePath)
			: isAbsolute(path)
				? artifact.absolutePath
				: relative(cwd, artifact.absolutePath);
	return { ...artifact, path: observedPath.replaceAll("\\", "/") };
};

function sessionCapabilities(ctx: ExtensionContext) {
	const checkpoint = [...ctx.sessionManager.getBranch()]
		.reverse()
		.find((entry) => "customType" in entry && entry.customType === "drone-capability-checkpoint-v1");
	const data =
		checkpoint && "data" in checkpoint ? (checkpoint.data as { capabilities?: string[] } | null) : null;
	return data?.capabilities || [];
}

function nativePorts(pi: NativeTaskHost, localReadCheck: () => boolean): WorkbenchPorts {
	return {
		readKnowledgeBinding: () => readKnowledgeBinding(pi.events),
		onHostEvent: (name, handler) => pi.events?.on?.(name, handler),
		readOnlyHint: (name) => pi.getAllTools().find((tool) => tool.name === name)?.annotations?.readOnlyHint,
		storage: (ctx) => readNativeSessionStorage((ctx as ExtensionContext).sessionManager),
		persist: async (ctx, record, signal) => {
			const { sessionManager } = ctx as ExtensionContext;
			signal.throwIfAborted();
			const before = readNativeSessionStorage(sessionManager);
			if (before.state === "needs-reopen") throw new Error(`Task storage needs-reopen: ${before.code}`);
			await pi.appendEntry(record.customType, record.data);
			signal.throwIfAborted();
			const after = readNativeSessionStorage(sessionManager);
			if (after.state === "needs-reopen") throw new Error(`Task storage needs-reopen: ${after.code}`);
			return { mode: after.mode, state: after.state };
		},
		post: (_ctx, { content, command, view, storage }) =>
			pi.sendMessage(
				{
					customType: TASK_STATUS_MESSAGE,
					display: true,
					content,
					details: {
						v: 1,
						operational: true,
						reportId: randomUUID(),
						command,
						taskView: view,
						taskStorage: storage,
					},
				},
				{ triggerTurn: false },
			),
		notifyError: (ctx, text) => ctx.ui.notify(text, "error"),
		...contextUi,
		capabilities: sessionCapabilities,
		continueTask: (_ctx, { taskId, prompt, nonce }) => {
			pi.sendMessage(
				{ customType: AUTO_CONTINUE, display: false, details: { v: 1, taskId, nonce }, content: prompt },
				{ triggerTurn: true, deliverAs: "followUp" },
			);
			return nonce;
		},
		continuationId: (message) =>
			message?.role === "custom" && message.customType === AUTO_CONTINUE
				? (message.details as { nonce?: string } | undefined)?.nonce
				: undefined,
		// Without deliverAs, Pi drops a user message sent while a run is starting.
		sendUserMessage: (_ctx, text, options) => pi.sendUserMessage(text, { ...options, deliverAs: "followUp" }),
		decision: (record) => pi.events.emit(TOPICS.decision, frozenCopy({ v: 1, record })),
		authorized: (ctx, authorization) =>
			pi.events.emit(
				TOPICS.authorized,
				frozenCopy({
					v: 1,
					sessionId: ctx?.sessionManager.getSessionId() ?? null,
					cwd: ctx?.cwd ?? null,
					authorization,
				}),
			),
		writeRoots: resolveWriteRoots,
		authorizeRead: (ctx, cwd, path, journal) =>
			authorizeTaskRead(pi.events, journal, ctx, { cwd, path, localCheck: localReadCheck() }),
		inspect,
		evidenceFiles: { inspect: inspectTaskFile, readText: (path) => readFile(path, "utf8") },
	};
}

/** `localReadCheck: false` (setting `pi-core.taskWorkbench: "off"`) refuses unanswered read checks. */
export function registerWorkbench(
	pi: NativeTaskHost,
	options: WorkbenchAdapterOptions & { localReadCheck?: () => boolean },
) {
	return registerWorkbenchAdapter(pi, nativePorts(pi, options.localReadCheck ?? (() => true)), options);
}
