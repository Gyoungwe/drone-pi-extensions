import {
	MEMORY_CONTEXT_BRAND as RUNTIME_MEMORY_CONTEXT_BRAND,
	MEMORY_CONTEXT_TOPIC as RUNTIME_MEMORY_CONTEXT_TOPIC,
} from "@gyoungwe/node-runtime/bus-protocol";
import type { MemoryLayer } from "./locations.js";
import type { MemoryChange } from "./store.js";

/**
 * `pi-core:memory.context`: who is writing in this session. A harness (Drone) answers with the
 * current bot; plain Pi has no answer and memory runs without an identity. The answer must carry
 * the brand below and be the only answer; anything else is treated as "no identity", so a third
 * extension cannot impersonate a bot to change that bot's entries. Authors never come from tool
 * parameters.
 */
export const MEMORY_CONTEXT_TOPIC: "pi-core:memory.context" = RUNTIME_MEMORY_CONTEXT_TOPIC;
export const MEMORY_CONTEXT_BRAND: symbol = RUNTIME_MEMORY_CONTEXT_BRAND;
export const MEMORY_CHANGED_TOPIC = "pi-core:memory.changed";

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

/** Each field is read once, so a getter cannot pass the checks with one value and return another. */
function identityFrom(value: unknown): MemoryIdentity | null {
	if (!value || typeof value !== "object") return null;
	const answer = value as Record<string | symbol, unknown>;
	const [brand, v, author, defaultLayer, rawAccess] = [
		answer[MEMORY_CONTEXT_BRAND],
		answer.v,
		answer.author,
		answer.defaultLayer,
		answer.access,
	];
	if (brand !== true || v !== 1) return null;
	if (typeof author !== "string" || !/^bot:[^\s]+$/u.test(author)) return null;
	const access = rawAccess && typeof rawAccess === "object" ? (rawAccess as Record<string, unknown>) : {};
	const modes = [...LAYERS].map((layer) => [layer, access[layer]] as const);
	return {
		author,
		...(typeof defaultLayer === "string" && LAYERS.has(defaultLayer)
			? { defaultLayer: defaultLayer as MemoryLayer }
			: {}),
		access: Object.fromEntries(
			modes.filter(([, mode]) => typeof mode === "string" && ACCESS.has(mode)),
		) as MemoryIdentity["access"],
	};
}

/**
 * Ask once per tool call; zero, several or unbranded answers all mean "no identity". The request
 * and its `reply` are frozen: Pi hands every listener the same object, and a listener ahead of the
 * harness could otherwise replace `reply` (or shadow its `call`) to drop the harness's answer and
 * leave its own as the only one.
 */
export async function requestMemoryIdentity(
	events: Bus,
	request: { sessionId: string; cwd: string },
): Promise<MemoryIdentity | null> {
	const replies: unknown[] = [];
	const reply = Object.freeze((value: unknown) => replies.push(value));
	events.emit(MEMORY_CONTEXT_TOPIC, Object.freeze({ v: 1, ...request, reply }));
	if (replies.length !== 1) return null;
	return identityFrom(await replies[0]);
}

/** Refuse a read or write the bot definition closes (`off` closes both, `read` closes writes). */
export function assertLayerAccess(identity: MemoryIdentity | null, layer: MemoryLayer, op: "read" | "write") {
	const mode = identity?.access?.[layer] ?? "readwrite";
	if (mode === "off") throw new Error(`${layer} memory is turned off for this bot.`);
	if (op === "write" && mode === "read") throw new Error(`${layer} memory is read-only for this bot.`);
}

/** A deep-frozen JSON copy (kept local: the library type graph must not reach the Pi SDK). */
function frozenCopy<T>(value: T): T {
	const freeze = (node: unknown) => {
		if (!node || typeof node !== "object") return;
		for (const child of Object.values(node)) freeze(child);
		Object.freeze(node);
	};
	const copy: T = structuredClone(value);
	freeze(copy);
	return copy;
}

/** The receipt for the harness ledger: no entry text ever goes over the bus. */
export function announceChange(
	events: Bus,
	change: MemoryChange,
	scope: { sessionId: string; projectPath: string },
) {
	// Deep-frozen: every listener gets the same object, so none can edit what the harness ledger sees.
	events.emit(
		MEMORY_CHANGED_TOPIC,
		frozenCopy({
			...change,
			sessionId: scope.sessionId,
			...(change.layer === "project" ? { projectPath: scope.projectPath } : {}),
		}),
	);
}
