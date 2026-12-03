import { TASK_STATUS_MESSAGE } from "./task-types.js";

/** Cards written by pi-core 0.x stay in old sessions; they are repaired the same way until 2.0. */
const STATUS_MESSAGES = new Set([TASK_STATUS_MESSAGE, "drone-task-status"]);

interface TaskToolMessage {
	role: string;
	content?: string | { type: string; id?: unknown }[];
	customType?: string;
	toolCallId?: string;
}

function restoreTaskToolOrder<Message extends TaskToolMessage>(messages: readonly Message[]) {
	const output: Message[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		output.push(message);
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		const calls = message.content.filter((b) => b.type === "toolCall");
		if (!calls.length) continue;
		const pending = new Set(calls.map((b) => b.id));
		if (pending.size !== calls.length || [...pending].some((id) => typeof id !== "string" || !id)) continue;
		const results: Message[] = [],
			statuses: Message[] = [];
		let j = i + 1;
		for (; j < messages.length && pending.size; j++) {
			const next = messages[j];
			if (next.role === "custom" && STATUS_MESSAGES.has(next.customType ?? "")) statuses.push(next);
			else if (next.role === "toolResult" && pending.has(next.toolCallId)) {
				pending.delete(next.toolCallId);
				results.push(next);
			} else break;
		}
		if (!pending.size && statuses.length) {
			output.push(...results, ...statuses);
			i = j - 1;
		}
	}
	return output;
}

export { restoreTaskToolOrder };
