import type { KnowledgeWritePorts } from "./write-ports.js";

/**
 * Package-private topic: the full entry asks the read-only entry for its session. Hosts and other
 * extensions must neither subscribe nor answer (README "Events").
 */
export const ATTACH_TOPIC = "pi-knowledge:session.attach";
/** Brand of a genuine handle: package name plus major version. */
export const SESSION_BRAND = Symbol.for("@gyoungwe/pi-knowledge/session@1");
/** Answer to every request after the first: the handle is single-use, so a second asker learns it lost. */
export const HANDLE_TAKEN = Symbol.for("@gyoungwe/pi-knowledge/session-taken@1");
export const MISSING_READONLY_ENTRY =
	"The pi-knowledge full entry (dist/index.mjs) needs the read-only entry (dist/index.readonly.mjs) in the same session; load both.";

/** The minimum the full entry needs: hand over its writer, run write tools and commands. */
export interface KnowledgeSessionHandle {
	readonly [SESSION_BRAND]: true;
	attachWriter(ports: KnowledgeWritePorts): void;
	execute(
		tool: string,
		id: string,
		params: unknown,
		signal: AbortSignal | undefined,
		update: unknown,
		ctx: unknown,
	): Promise<unknown>;
	command(name: string, args: string, ctx: unknown): Promise<unknown>;
	/** A host UI write (`pi-knowledge:review` / `pi-knowledge:tidy` / `pi-knowledge:categories`) run on the session's runtime. */
	hostWrite(
		topic: "review" | "tidy" | "categories",
		action: string,
		input: unknown,
		cwd: string | null,
	): Promise<unknown>;
}

interface AttachRequest {
	readonly v: 1;
	reply(handle: unknown): void;
}

interface Bus {
	on(topic: string, handler: (payload: unknown) => void): () => void;
	emit(topic: string, payload: unknown): void;
}

function isHandle(value: unknown): value is KnowledgeSessionHandle {
	return (
		typeof value === "object" && value !== null && (value as Record<symbol, unknown>)[SESSION_BRAND] === true
	);
}

/** Ask once; exactly one branded answer is accepted, anything else is a clear error. */
export function requestSessionHandle(events: Bus): KnowledgeSessionHandle {
	const replies: unknown[] = [];
	const request: AttachRequest = { v: 1, reply: (handle) => replies.push(handle) };
	events.emit(ATTACH_TOPIC, request);
	if (replies.length === 0) throw new Error(MISSING_READONLY_ENTRY);
	if (replies.length > 1)
		throw new Error(`${ATTACH_TOPIC} was answered more than once; refusing the session`);
	if (replies[0] === HANDLE_TAKEN)
		throw new Error(`${ATTACH_TOPIC} handle was already given to another requester; refusing the session`);
	if (!isHandle(replies[0]))
		throw new Error(`${ATTACH_TOPIC} was answered by something other than pi-knowledge`);
	return replies[0];
}

/**
 * The read-only entry hands its handle out once; unknown versions are ignored. Single use keeps a
 * third extension that asks before the full entry from sharing the writer: the full entry then sees
 * HANDLE_TAKEN and refuses, and a later asker gets HANDLE_TAKEN instead of the attached session.
 */
export function answerSessionAttach(events: Bus, handle: KnowledgeSessionHandle): () => void {
	const state = { given: false };
	return events.on(ATTACH_TOPIC, (payload) => {
		const request = payload as Partial<AttachRequest> | null;
		if (request?.v !== 1 || typeof request.reply !== "function") return;
		const answer = state.given ? HANDLE_TAKEN : handle;
		state.given = true;
		request.reply(answer);
	});
}
