import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { discoverBots } from "../discovery.js";
import { getPiBotsPaths } from "../paths.js";
import type {
	BotMemoryAccess,
	BotPermission,
	BotProposalDetails,
	BotProposalDraft,
	MemoryAccess,
	MemoryLayer,
} from "../types.js";
import { PI_BOTS_NAMESPACE } from "./meta.js";

export const PROTECTED_BUNDLED_BOT_IDS: ReadonlySet<string> = new Set([
	"main",
	"review",
	"knowledge",
	"literature",
	"analysis",
]);

const DEFAULT_PROPOSAL_TOOLS = ["read", "grep", "find", "ls"];
const VALID_LAYERS = new Set<MemoryLayer>(["project", "global"]);
const VALID_ACCESS = new Set<MemoryAccess>(["off", "read", "readwrite"]);

export function sanitizeBotId(raw: string): string {
	return raw
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
}

function hasControlOrLineBreak(value: string): boolean {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code <= 0x1f || code === 0x7f || code === 0x85 || code === 0x2028 || code === 0x2029) {
			return true;
		}
	}
	return false;
}

function assertSingleLineScalar(value: string, label: string): string {
	if (hasControlOrLineBreak(value)) {
		throw new Error(`Bot proposal ${label} must not contain control characters or line breaks.`);
	}
	return value;
}

function parseStringArray(raw: unknown, fallback: string[], label: string): string[] {
	const items = Array.isArray(raw)
		? raw.map((v) => String(v).trim()).filter((v) => v.length > 0)
		: typeof raw === "string"
			? raw
					.split(",")
					.map((v) => v.trim())
					.filter((v) => v.length > 0)
			: [...fallback];
	return items.map((item) => assertSingleLineScalar(item, label));
}

function parseMemoryAccess(raw: unknown): BotMemoryAccess {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const rec = raw as Record<string, unknown>;
	const out: BotMemoryAccess = {};
	for (const layer of VALID_LAYERS) {
		const mode = rec[layer];
		if (typeof mode === "string" && VALID_ACCESS.has(mode as MemoryAccess)) {
			out[layer] = mode as MemoryAccess;
		}
	}
	return out;
}

function parseCalls(raw: unknown, isReview: boolean): "*" | string[] {
	if (isReview) return [];
	if (raw === undefined || raw === null || raw === "*") return "*";
	if (Array.isArray(raw)) {
		return raw
			.map((v) => String(v).trim())
			.filter((v) => v.length > 0)
			.map((v) => assertSingleLineScalar(v, "calls"));
	}
	if (typeof raw === "string") {
		const trimmed = raw.trim();
		if (trimmed === "*" || trimmed.length === 0) return "*";
		return trimmed
			.split(",")
			.map((v) => v.trim())
			.filter((v) => v.length > 0)
			.map((v) => assertSingleLineScalar(v, "calls"));
	}
	return "*";
}

function quoteYaml(value: string): string {
	const needsQuote =
		hasControlOrLineBreak(value) ||
		/[,:#[\]{}&*!|>'"%@`]/u.test(value) ||
		/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/iu.test(value) ||
		value.startsWith("-") ||
		value.startsWith(" ") ||
		value.endsWith(" ");
	if (!needsQuote) return value;
	return JSON.stringify(value).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
}

export function renderBotProposalMarkdown(draft: BotProposalDraft): string {
	const lines: string[] = [
		"---",
		`name: ${quoteYaml(draft.name)}`,
		`description: ${quoteYaml(draft.description)}`,
		`id: ${draft.id}`,
		`tools: [${draft.tools.map(quoteYaml).join(", ")}]`,
	];
	if (draft.skills.length > 0) lines.push(`skills: [${draft.skills.map(quoteYaml).join(", ")}]`);
	if (draft.extensions.length > 0) lines.push(`extensions: [${draft.extensions.map(quoteYaml).join(", ")}]`);
	if (draft.mcpServers && draft.mcpServers.length > 0) {
		lines.push(`mcp-servers: [${draft.mcpServers.map(quoteYaml).join(", ")}]`);
	}
	if (draft.memory) lines.push(`memory: ${draft.memory}`);
	if (Object.keys(draft.memoryAccess).length > 0) {
		const pairs = Object.entries(draft.memoryAccess).map(([k, v]) => `${k}: ${v}`);
		lines.push(`memory-access: { ${pairs.join(", ")} }`);
	}
	lines.push(`permission: ${draft.permission}`);
	lines.push(draft.calls === "*" ? 'calls: "*"' : `calls: [${draft.calls.map(quoteYaml).join(", ")}]`);
	if (draft.avatar) lines.push(`avatar: ${quoteYaml(draft.avatar)}`);
	lines.push("enabled: true", "---", "", draft.body.trim(), "");
	return lines.join("\n");
}

function deriveNonCollidingId(name: string, taken: Set<string>): string {
	const base = sanitizeBotId(name) || `bot-${randomBytes(3).toString("hex")}`;
	if (!taken.has(base)) return base;
	for (let i = 2; i <= 50; i += 1) {
		const candidate = `${base}-${i}`;
		if (!taken.has(candidate)) return candidate;
	}
	return `${base}-${randomBytes(2).toString("hex")}`;
}

export function buildBotProposalDraft(
	raw: Record<string, unknown>,
	existingIds: Set<string>,
	protectedIds: Set<string>,
): { draft: BotProposalDraft; conflicts: string[]; explicitId: boolean } {
	const name = typeof raw.name === "string" ? raw.name.trim() : "";
	const description = typeof raw.description === "string" ? raw.description.trim() : "";
	const body = typeof raw.body === "string" ? raw.body.trim() : "";
	if (!name) throw new Error("Bot proposal requires a non-empty name.");
	if (!description) throw new Error("Bot proposal requires a non-empty description.");
	if (!body) throw new Error("Bot proposal requires a non-empty body.");
	assertSingleLineScalar(name, "name");
	assertSingleLineScalar(description, "description");

	const rawId = typeof raw.id === "string" && raw.id.trim().length > 0 ? raw.id.trim() : undefined;
	const explicitId = rawId !== undefined;
	const taken = new Set<string>([...existingIds, ...protectedIds]);
	const id = explicitId ? sanitizeBotId(rawId) : deriveNonCollidingId(name, taken);
	if (!id) throw new Error("Bot id must contain at least one ASCII letter or digit.");

	const conflicts: string[] = [];
	if (protectedIds.has(id)) {
		conflicts.push(`Protected bundled bot id "${id}" cannot be overridden.`);
	}
	if (existingIds.has(id)) {
		conflicts.push(`Bot id "${id}" already exists in the current roster.`);
	}
	if (id === "review" && raw.calls !== undefined && !(Array.isArray(raw.calls) && raw.calls.length === 0)) {
		conflicts.push('Bot id "review" must use calls: [] to preserve review independence.');
	}

	const permission: BotPermission = raw.permission === "full" ? "full" : "ask";
	if (raw.permission !== undefined && raw.permission !== "ask" && raw.permission !== "full") {
		throw new Error('permission must be "ask" or "full".');
	}
	const memoryRaw = typeof raw.memory === "string" ? raw.memory.trim() : undefined;
	if (memoryRaw !== undefined && !VALID_LAYERS.has(memoryRaw as MemoryLayer)) {
		throw new Error('memory must be "project" or "global".');
	}
	const memory = memoryRaw as MemoryLayer | undefined;
	const avatar =
		typeof raw.avatar === "string" && raw.avatar.trim()
			? assertSingleLineScalar(raw.avatar.trim(), "avatar")
			: undefined;
	const mcpServers = parseStringArray(raw.mcpServers ?? raw["mcp-servers"], [], "mcpServers");
	const draft: BotProposalDraft = {
		id,
		name,
		description,
		tools: parseStringArray(raw.tools, DEFAULT_PROPOSAL_TOOLS, "tools"),
		skills: parseStringArray(raw.skills, [], "skills"),
		extensions: parseStringArray(raw.extensions, [], "extensions"),
		...(mcpServers.length > 0 ? { mcpServers } : {}),
		...(memory ? { memory } : {}),
		memoryAccess: parseMemoryAccess(raw.memoryAccess ?? raw["memory-access"]),
		permission,
		calls: parseCalls(raw.calls, id === "review"),
		...(avatar ? { avatar } : {}),
		body,
	};
	return { draft, conflicts, explicitId };
}

async function executeBotPropose(pi: ExtensionAPI, rawParams: unknown, ctx: ExtensionContext) {
	const params = (rawParams ?? {}) as Record<string, unknown>;
	const roster = await discoverBots({
		cwd: ctx.cwd,
		projectTrusted: ctx.isProjectTrusted(),
		events: pi.events,
	});
	const existingIds = new Set(roster.map((b) => b.id));
	const protectedIds = new Set<string>(PROTECTED_BUNDLED_BOT_IDS);
	for (const bot of roster) {
		if (bot.bundled) protectedIds.add(bot.id);
	}
	const { draft, conflicts } = buildBotProposalDraft(params, existingIds, protectedIds);
	const markdown = renderBotProposalMarkdown(draft);
	const targetPath = join(getPiBotsPaths().userAgentsDir, `${draft.id}.md`);
	const details: BotProposalDetails = {
		v: 1,
		kind: "bot-proposal",
		draft,
		markdown,
		targetPath,
		conflicts,
	};
	const summary =
		conflicts.length > 0
			? `Drafted bot proposal "${draft.name}" (${draft.id}) with ${conflicts.length} conflict(s): ${conflicts.join(" ")}`
			: `Drafted bot proposal "${draft.name}" (${draft.id}). Not written to disk; user may run /bot create to save at ${targetPath}.`;
	return {
		content: [{ type: "text" as const, text: summary }],
		details,
	};
}

export function makeBotProposeTool(pi: ExtensionAPI): ToolDefinition {
	return {
		name: "bot_propose",
		label: "Bots · propose bot",
		description:
			"Propose a new user bot definition as a read-only draft card without writing to disk. Users save it via /bot create.（草拟新智能体角色配置）",
		parameters: {
			type: "object",
			properties: {
				id: { type: "string" },
				name: { type: "string" },
				description: { type: "string" },
				tools: { type: "array", items: { type: "string" } },
				skills: { type: "array", items: { type: "string" } },
				extensions: { type: "array", items: { type: "string" } },
				mcpServers: { type: "array", items: { type: "string" } },
				memory: { type: "string", enum: ["project", "global"] },
				memoryAccess: { type: "object" },
				permission: { type: "string", enum: ["ask", "full"] },
				calls: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
				avatar: { type: "string" },
				body: { type: "string" },
			},
			required: ["name", "description", "body"],
			additionalProperties: false,
		},
		namespace: PI_BOTS_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		execute: async (_id, rawParams, _signal, _update, ctx) => executeBotPropose(pi, rawParams, ctx),
	};
}
