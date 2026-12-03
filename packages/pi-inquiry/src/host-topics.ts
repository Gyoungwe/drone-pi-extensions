import { Parse } from "typebox/value";
import {
	type InquiryComputeEvent,
	type InquiryDecisionEvent,
	InquiryEventProjector,
	type InquiryLocalExecutionEvent,
	type InquiryTaskTerminalEvent,
} from "./event-projection.js";
import {
	computeEventSchema,
	decisionEventSchema,
	localExecutionEventSchema,
	taskTerminalEventSchema,
} from "./event-schema.js";
import type { InquiryService } from "./service.js";

/** Topics the Drone harness publishes on `pi.events`; plain Pi has no publisher (README "Events"). */
export const HOST_EVENT_TOPICS = [
	"pi-inquiry:host.compute",
	"pi-inquiry:host.task-terminal",
	"pi-inquiry:host.local-execution",
	"pi-inquiry:host.decision",
] as const;
type HostTopic = (typeof HOST_EVENT_TOPICS)[number];

const MAX_PENDING = 256;
const MAX_BYTES = 1024 * 1024;
const artifactFields =
	"id path bytes size sha256 location purpose status parentIds runId sourceKind sourceId".split(" ");
const fieldsByTopic = {
	"pi-inquiry:host.compute":
		"id projectId sessionId turn codeFingerprint parameters runProvenance artifacts jobId type at status cursor detail runId startedAt hostId manifest".split(
			" ",
		),
	"pi-inquiry:host.task-terminal":
		"id projectId sessionId turn codeFingerprint parameters runProvenance artifacts taskId runId status at startedAt detail manifest".split(
			" ",
		),
	"pi-inquiry:host.local-execution":
		"id projectId sessionId turn codeFingerprint parameters runProvenance artifacts toolName startedAt finishedAt outcome".split(
			" ",
		),
	"pi-inquiry:host.decision": ["id", "projectId", "kind", "summary", "basis", "affectedArtifactIds", "at"],
} satisfies Record<HostTopic, readonly string[]>;

type BufferedPayload =
	| { topic: "pi-inquiry:host.compute"; projectId: string; payload: InquiryComputeEvent }
	| { topic: "pi-inquiry:host.task-terminal"; projectId: string; payload: InquiryTaskTerminalEvent }
	| { topic: "pi-inquiry:host.local-execution"; projectId: string; payload: InquiryLocalExecutionEvent }
	| { topic: "pi-inquiry:host.decision"; projectId: string; payload: InquiryDecisionEvent };
export type BufferedEvent = BufferedPayload & { readonly sequence: number; readonly bytes: number };

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pick(value: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
	const selected: Record<string, unknown> = {};
	for (const field of fields) if (Object.hasOwn(value, field)) selected[field] = value[field];
	return selected;
}

function sanitizeArtifacts(value: unknown): unknown {
	if (!Array.isArray(value)) return value;
	return value.map((entry) => (isRecord(entry) ? pick(entry, artifactFields) : entry));
}

function sanitizePayload(topic: HostTopic, value: unknown): BufferedPayload {
	if (!isRecord(value)) throw new Error("host event payload must be an object");
	const payload = pick(value, fieldsByTopic[topic]);
	if (Object.hasOwn(payload, "artifacts")) payload.artifacts = sanitizeArtifacts(payload.artifacts);
	if (isRecord(payload.manifest)) {
		const manifest = pick(payload.manifest, ["entries"]);
		if (Object.hasOwn(manifest, "entries")) manifest.entries = sanitizeArtifacts(manifest.entries);
		payload.manifest = manifest;
	}
	if (typeof payload.projectId !== "string" || !payload.projectId.trim())
		throw new Error("host event projectId is required");
	const projectId = payload.projectId;
	switch (topic) {
		case "pi-inquiry:host.compute":
			return { topic, projectId, payload: Parse(computeEventSchema, payload) };
		case "pi-inquiry:host.task-terminal":
			return { topic, projectId, payload: Parse(taskTerminalEventSchema, payload) };
		case "pi-inquiry:host.local-execution":
			return { topic, projectId, payload: Parse(localExecutionEventSchema, payload) };
		case "pi-inquiry:host.decision":
			return { topic, projectId, payload: Parse(decisionEventSchema, payload) };
	}
}

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object") {
		for (const child of Object.values(value)) deepFreeze(child);
		Object.freeze(value);
	}
	return value;
}

export function normalizeProjectId(value: string | undefined): string {
	const trimmed = (value ?? "").trim();
	return trimmed === "/" ? trimmed : trimmed.replace(/[\\/]+$/u, "");
}

interface EventBus {
	on(channel: string, handler: (data: unknown) => void): () => void;
}
export interface HostEventFact {
	readonly topic: HostTopic;
	readonly id: string;
}

/**
 * Bounded in-memory buffer of harness events. Nothing is written when an event arrives; the next
 * approved ledger write projects the buffered events of its project in the same SQLite transaction.
 */
export class InquiryHostEventBuffer {
	private readonly pending: BufferedEvent[] = [];
	private readonly seen = new Set<string>();
	private unsubscribe: Array<() => void> = [];
	private pendingBytes = 0;
	private sequence = 0;
	private malformed = 0;
	private overflowedValue = false;

	/** Subscribe anew; Pi's `/reload` drops bus listeners, so callers run this on every session_start. */
	subscribe(bus: EventBus): void {
		this.dispose();
		this.unsubscribe = HOST_EVENT_TOPICS.map((topic) => bus.on(topic, (data) => this.receive(topic, data)));
	}

	diagnostics(projectId: string | undefined) {
		return {
			subscribed: this.unsubscribe.length === HOST_EVENT_TOPICS.length,
			pending: projectId ? this.forProject(projectId).length : 0,
			overflowed: this.overflowedValue,
			droppedMalformed: this.malformed,
		};
	}

	private forProject(projectId: string): BufferedEvent[] {
		return this.pending.filter(
			(entry) => normalizeProjectId(entry.projectId) === normalizeProjectId(projectId),
		);
	}

	private receive(topic: HostTopic, data: unknown): void {
		// Unknown payload versions are ignored, not counted as malformed (conventions section 3).
		if (!isRecord(data) || data.v !== 1) return;
		try {
			this.accept(topic, data.event);
		} catch {
			this.malformed++;
		}
	}

	private accept(topic: HostTopic, event: unknown): void {
		const parsed = sanitizePayload(topic, event);
		const serialized = JSON.stringify({ topic, payload: parsed.payload });
		if (this.seen.has(serialized)) return;
		if (this.overflowedValue) return;
		const bytes = Buffer.byteLength(serialized, "utf8");
		if (this.pending.length >= MAX_PENDING || this.pendingBytes + bytes > MAX_BYTES) {
			this.overflowedValue = true;
			return;
		}
		this.seen.add(serialized);
		// Buffer a deep-frozen copy: the bus hands every listener the same object, so neither the
		// publisher nor a later listener can change what the next approved write projects.
		const payload = deepFreeze(JSON.parse(serialized).payload) as typeof parsed.payload;
		this.pending.push({ ...parsed, payload, sequence: ++this.sequence, bytes } as BufferedEvent);
		this.pendingBytes += bytes;
	}

	/** Project this project's buffered events inside an open ledger transaction. */
	async project(service: InquiryService): Promise<readonly BufferedEvent[]> {
		const selected = this.forProject(service.storage.projectId);
		const projector = new InquiryEventProjector(service.storage, service, normalizeProjectId);
		for (const entry of selected) {
			if (entry.topic === "pi-inquiry:host.compute") await projector.recordComputeEvent(entry.payload);
			else if (entry.topic === "pi-inquiry:host.task-terminal")
				await projector.recordTaskTerminal(entry.payload);
			else if (entry.topic === "pi-inquiry:host.local-execution")
				await projector.recordLocalExecution(entry.payload);
			else await projector.recordDecision(entry.payload);
		}
		return selected;
	}

	/** Drop events whose transaction committed. */
	commit(selected: readonly BufferedEvent[]): HostEventFact[] {
		const done = new Set(selected.map((entry) => entry.sequence));
		this.pending.splice(0, this.pending.length, ...this.pending.filter((entry) => !done.has(entry.sequence)));
		this.pendingBytes -= selected.reduce((total, entry) => total + entry.bytes, 0);
		return selected.map((entry) => ({ topic: entry.topic, id: entry.payload.id }));
	}

	dispose(): void {
		for (const unsubscribe of this.unsubscribe.splice(0)) unsubscribe();
	}
}
