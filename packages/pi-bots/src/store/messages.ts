import { getPiBotsPaths } from "../paths.js";
import type { BotMessageEnvelope, BotMessageKind } from "../types-envelope.js";
import { readJsonSafe, withIndexLock, writeFileAtomic } from "./atomic.js";

interface MessagesFileShape {
	v: 2;
	messages: BotMessageEnvelope[];
}

export interface BotMessageFilter {
	kind?: BotMessageKind;
	from?: string;
	to?: string;
	requestId?: string;
	inReplyTo?: string;
}

const MAX_STORED_MESSAGES = 500;

function readAllMessages(agentDirOverride?: string): BotMessageEnvelope[] {
	const { messagesFile } = getPiBotsPaths(agentDirOverride);
	const raw = readJsonSafe<Partial<MessagesFileShape>>(messagesFile);
	if (raw === undefined) return [];
	if (raw?.v !== 2 || !Array.isArray(raw.messages)) throw new Error("Invalid messages index");
	const valid = raw.messages.every(
		(entry: unknown): entry is BotMessageEnvelope =>
			Boolean(entry) &&
			typeof entry === "object" &&
			(entry as Partial<BotMessageEnvelope>).version === 2 &&
			typeof (entry as Partial<BotMessageEnvelope>).id === "string" &&
			typeof (entry as Partial<BotMessageEnvelope>).kind === "string" &&
			typeof (entry as Partial<BotMessageEnvelope>).from === "string" &&
			typeof (entry as Partial<BotMessageEnvelope>).to === "string" &&
			typeof (entry as Partial<BotMessageEnvelope>).summary === "string",
	);
	if (!valid) throw new Error("Invalid message record");
	return raw.messages;
}

export function saveBotMessage(envelope: BotMessageEnvelope, agentDirOverride?: string): BotMessageEnvelope {
	return withIndexLock(getPiBotsPaths(agentDirOverride).messagesFile, () => {
		const { messagesFile } = getPiBotsPaths(agentDirOverride);
		const existing = readAllMessages(agentDirOverride);
		const next = [...existing.filter((entry) => entry.id !== envelope.id), envelope].slice(
			-MAX_STORED_MESSAGES,
		);
		writeFileAtomic(messagesFile, `${JSON.stringify({ v: 2, messages: next }, null, 2)}\n`);
		return envelope;
	});
}

export function readBotMessage(id: string, agentDirOverride?: string): BotMessageEnvelope | undefined {
	return readAllMessages(agentDirOverride).find((entry) => entry.id === id);
}

export function findBotMessageByRequestId(
	requestId: string,
	agentDirOverride?: string,
): BotMessageEnvelope | undefined {
	const matches = readAllMessages(agentDirOverride).filter((entry) => entry.requestId === requestId);
	return matches.find((entry) => entry.kind === "question" || entry.kind === "handoff") ?? matches.at(-1);
}

export function listBotMessages(
	filter: BotMessageFilter = {},
	agentDirOverride?: string,
): BotMessageEnvelope[] {
	return readAllMessages(agentDirOverride)
		.filter((entry) => {
			if (filter.kind && entry.kind !== filter.kind) return false;
			if (filter.from && entry.from !== filter.from) return false;
			if (filter.to && entry.to !== filter.to) return false;
			if (filter.requestId && entry.requestId !== filter.requestId) return false;
			if (filter.inReplyTo && entry.inReplyTo !== filter.inReplyTo) return false;
			return true;
		})
		.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
