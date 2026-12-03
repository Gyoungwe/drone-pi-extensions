import type { MemoryLayer } from "./locations.js";
import type { MemoryChange } from "./store.js";

/**
 * `pi-core:memory.context`: who is writing in this session. A harness (Drone) answers with the
 * current bot; plain Pi has no answer and memory runs without an identity. The answer must carry
 * the brand below and be the only answer; anything else is treated as "no identity", so a third
 * extension cannot impersonate a bot to change that bot's entries. Authors never come from tool
 * parameters.
 */
export const MEMORY_CONTEXT_TOPIC = "pi-core:memory.context";
export const MEMORY_CHANGED_TOPIC = "pi-core:memory.changed";
/** Package name plus major version; a new major gets a new brand. */
export const MEMORY_CONTEXT_BRAND = Symbol.for("@gyoungwe/pi-core/memory-context@1");

export type MemoryAccess = "off" | "read" | "readwrite";

export interface MemoryIdentity {
	/** Always `bot:<id>`; the user never writes through a session. */
	author: string;
	defaultLayer?: MemoryLayer;
	access?: Partial<Record<MemoryLayer, MemoryAccess>>;
}

interface Bus {
	emit(topic: string, payload: unknown): void;
}

const LAYERS = new Set(["project", "global"]);
const ACCESS = new Set(["off", "read", "readwrite"]);

function identityFrom(value: unknown): MemoryIdentity | null {
	if (!value || typeof value !== "object") return null;
	const answer = value as Record<string | symbol, unknown>;
	if (answer[MEMORY_CONTEXT_BRAND] !== true || answer.v !== 1) return null;
	if (typeof answer.author !== "string" || !/^bot:[^\s]+$/u.test(answer.author)) return null;
	const access = (answer.access ?? {}) as Record<string, unknown>;
	return {
		author: answer.author,
		...(LAYERS.has(answer.defaultLayer as string)
			? { defaultLayer: answer.defaultLayer as MemoryLayer }
			: {}),
		access: Object.fromEntries(
			[...LAYERS]
				.filter((layer) => ACCESS.has(access[layer] as string))
				.map((layer) => [layer, access[layer]]),
		) as MemoryIdentity["access"],
	};
}

/** Ask once per tool call; zero, several or unbranded answers all mean "no identity". */
export async function requestMemoryIdentity(
	events: Bus,
	request: { sessionId: string; cwd: string },
): Promise<MemoryIdentity | null> {
	const replies: unknown[] = [];
	events.emit(MEMORY_CONTEXT_TOPIC, { v: 1, ...request, reply: (value: unknown) => replies.push(value) });
	if (replies.length !== 1) return null;
	return identityFrom(await replies[0]);
}

/** Refuse a read or write the bot definition closes (`off` closes both, `read` closes writes). */
export function assertLayerAccess(identity: MemoryIdentity | null, layer: MemoryLayer, op: "read" | "write") {
	const mode = identity?.access?.[layer] ?? "readwrite";
	if (mode === "off") throw new Error(`${layer} memory is turned off for this bot.`);
	if (op === "write" && mode === "read") throw new Error(`${layer} memory is read-only for this bot.`);
}

/** The receipt for the harness ledger: no entry text ever goes over the bus. */
export function announceChange(
	events: Bus,
	change: MemoryChange,
	scope: { sessionId: string; projectPath: string },
) {
	events.emit(MEMORY_CHANGED_TOPIC, {
		...change,
		sessionId: scope.sessionId,
		...(change.layer === "project" ? { projectPath: scope.projectPath } : {}),
	});
}
