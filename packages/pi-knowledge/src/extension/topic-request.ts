/** Shared shape of this package's request topics (conventions §3); no IO. */
export const READ_TOPIC = "pi-knowledge:read";
export const REVIEW_TOPIC = "pi-knowledge:review";
export const TIDY_TOPIC = "pi-knowledge:tidy";
export const CATEGORIES_TOPIC = "pi-knowledge:categories";

export interface TopicRequest {
	readonly v: 1;
	readonly query?: string;
	readonly action?: string;
	readonly input?: unknown;
	readonly cwd?: string;
	reply(result: Promise<unknown>): void;
}

interface Bus {
	on(topic: string, handler: (payload: unknown) => void): () => void;
}

/** Answer `topic` synchronously with a Promise; unknown versions get no reply. */
export function answerTopic(
	events: Bus,
	topic: string,
	handle: (name: string, input: unknown, cwd: string | null) => Promise<unknown>,
	field: "query" | "action",
): () => void {
	return events.on(topic, (payload) => {
		const request = payload as Partial<TopicRequest> | null;
		if (request?.v !== 1 || typeof request.reply !== "function") return;
		const name = request[field];
		const work =
			typeof name === "string"
				? handle(name, request.input ?? {}, typeof request.cwd === "string" ? request.cwd : null).then(
						(result) => ({ v: 1, [field]: name, result }),
					)
				: Promise.reject(new Error(`${topic} needs a ${field}`));
		request.reply(work);
		// Prevent unhandled rejections if the caller drops or overwrites this reply across multiple listeners.
		void work.catch(() => undefined);
	});
}
