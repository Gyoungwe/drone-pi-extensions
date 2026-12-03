import { realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KnowledgeBinding } from "./workbench-adapter.js";

/**
 * pi-core's `pi.events` topics (README "Events"). Every request works with nobody answering:
 * knowledge binding falls back to "none", a read check falls back to pi-core's own rule.
 */
export const TOPICS = {
	knowledgeRead: "pi-knowledge:read",
	readCheck: "pi-core:task.read-check",
	authorized: "pi-core:task.authorized",
	decision: "pi-core:task.decision",
	/** Published by the harness when it evicts tool results from the model context. */
	contextEvicted: "pi-core:host.context-evicted",
} as const;

type Bus = Pick<ExtensionAPI["events"], "emit">;
type Reply = (value: unknown) => void;

/**
 * One request; zero answers is `undefined`, more than one is refused (never trust the first). The
 * request and its `reply` are frozen so a listener ahead of the harness cannot replace `reply` (or
 * shadow its `call`) and silence it.
 */
async function request(events: Bus, topic: string, payload: Record<string, unknown>) {
	const replies: unknown[] = [];
	const reply: Reply = Object.freeze((value: unknown) => replies.push(value));
	events.emit(topic, Object.freeze({ v: 1, ...payload, reply }));
	if (replies.length > 1) throw new Error(`${topic} was answered more than once; refusing the answer`);
	return replies.length ? { answer: await replies[0] } : undefined;
}

/**
 * A deep-frozen copy for an announcement. Pi hands every listener the same object, so a listener
 * ahead of the harness could otherwise edit what the harness sees (for example, turn the end of a
 * write authorization back into a grant). Announcements are JSON data.
 */
export function frozenCopy<T>(value: T): T {
	const freeze = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		for (const child of Object.values(node)) freeze(child);
		Object.freeze(node);
	};
	const copy: T = JSON.parse(JSON.stringify(value));
	freeze(copy);
	return copy;
}

function bindingFrom(value: unknown): KnowledgeBinding | null {
	const binding = (value as { binding?: unknown } | null)?.binding as
		| Record<string, unknown>
		| null
		| undefined;
	if (!binding || typeof binding.vaultId !== "string" || !Number.isInteger(binding.revision)) return null;
	return {
		vaultId: binding.vaultId,
		revision: binding.revision as number,
		...(typeof binding.vault === "string" ? { vault: binding.vault } : {}),
	};
}

/** The current Vault binding from pi-knowledge's read topic (`kind: "overview"`); none without pi-knowledge. */
export async function readKnowledgeBinding(events: Bus): Promise<KnowledgeBinding | null> {
	const replied = await request(events, TOPICS.knowledgeRead, { kind: "overview" });
	return replied ? bindingFrom(replied.answer) : null;
}

const contains = (root: string, file: string) => {
	const path = relative(root, file);
	return path !== "" && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
};

export interface ReadCheckJournal {
	readRoots(): string[];
}

/** pi-core's own rule: interactive sessions may read back inside a directory the task was authorized for. */
async function localReadCheck(journal: ReadCheckJournal, ctx: ExtensionContext, file: string) {
	if (ctx.hasUI === false || !ctx.ui?.select) return false;
	const root = journal.readRoots().find((candidate) => contains(candidate, file));
	if (!root) return false;
	return (await realpath(root)) === root && journal.readRoots().includes(root);
}

/**
 * Before reading a task file back, ask `pi-core:task.read-check`; a single answer decides. Without an
 * answer pi-core applies its own rule, unless `pi-core.taskWorkbench` is "off" (then reads are refused).
 */
export async function authorizeTaskRead(
	events: Bus,
	journal: ReadCheckJournal,
	ctx: ExtensionContext | undefined,
	options: { cwd: string; path: string; localCheck: boolean },
) {
	if (!ctx) throw new Error("No current session; refusing recovery read.");
	ctx.signal?.throwIfAborted();
	const file = resolve(options.cwd, options.path);
	const replied = await request(events, TOPICS.readCheck, {
		sessionId: ctx.sessionManager.getSessionId(),
		cwd: options.cwd,
		path: file,
	});
	const allowed = replied
		? replied.answer === true
		: options.localCheck && (await localReadCheck(journal, ctx, file));
	ctx.signal?.throwIfAborted();
	if (!allowed) throw new Error("Current permission policy denied this read.");
}
