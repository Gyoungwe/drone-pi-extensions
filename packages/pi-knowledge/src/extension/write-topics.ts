import type { KnowledgeSessionHandle } from "./session-attach.js";
import { answerTopic, CATEGORIES_TOPIC, REVIEW_TOPIC, TIDY_TOPIC } from "./topic-request.js";

/** The full entry answers the host's write topics; the work runs on the borrowed session. */
export function registerWriteTopics(
	events: Parameters<typeof answerTopic>[0],
	session: () => KnowledgeSessionHandle,
): () => void {
	const stops = [
		answerTopic(
			events,
			REVIEW_TOPIC,
			async (action, input, cwd) => session().hostWrite("review", action, input, cwd),
			"action",
		),
		answerTopic(
			events,
			TIDY_TOPIC,
			async (action, input, cwd) => session().hostWrite("tidy", action, input, cwd),
			"action",
		),
		answerTopic(
			events,
			CATEGORIES_TOPIC,
			async (action, input, cwd) => session().hostWrite("categories", action, input, cwd),
			"action",
		),
	];
	return () => {
		for (const stop of stops) stop();
	};
}
