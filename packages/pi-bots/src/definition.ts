import { basename } from "node:path";
import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { splitFrontmatterBlock } from "@gyoungwe/node-runtime/frontmatter";
import { parseFrontmatterYaml } from "./frontmatter.js";
import type {
	BotDefinition,
	BotMemoryAccess,
	BotPermission,
	BotScheduleEntry,
	BotSourceKind,
	MemoryAccess,
	MemoryLayer,
} from "./types.js";

const DEFAULT_READONLY_TOOLS = ["read", "grep", "find", "ls"];
const WRITE_TOOL_NAMES = new Set([
	"write",
	"edit",
	"bash",
	"powershell",
	"notebook_edit",
	"item_open",
	"item_update",
	"item_note",
	"item_close",
	"bot_send",
	"bot_wait",
	"subagent_control",
	"handoff_candidates",
	"research_plan",
	"memory_save",
	"todo",
	"ssh",
	"direct_job",
	"ssh_probe",
	"task_start",
	"task_cancel",
	"bio_environment",
	"bio_env_registry",
	"omics_fetch",
	"evidence_capture",
	"evidence_freeze_plan",
	"experiment_ledger_record",
	"provenance_graph_record",
	"inquiry_bind",
	"inquiry_record",
	"inquiry_decision",
	"inquiry_rerun",
	"inquiry_promote_run",
	"inquiry_recover",
	"knowledge_cloud_sync",
	"knowledge_delegate",
	"knowledge_explainer",
	"knowledge_maintain",
	"knowledge_manage_categories",
	"knowledge_tidy_plan",
	"knowledge_topic",
	"knowledge_wiki",
	"research_archive_explainer",
	"research_archive_topic",
	"research_delegate_knowledge",
	"research_deposit_research_note",
	"research_loop",
	"research_maintain_knowledge",
	"research_propose_wiki_update",
	"research_update_topic",
	"research_zotero_save",
	"research_zotero_update",
	"analysis_run",
	"studio_import",
	"studio_distill_skill",
	"discovery_bind_workspace",
	"discovery_create_plan",
	"discovery_record_inquiry",
	"discovery_list_kernels",
	"discovery_create_kernel",
	"discovery_execute_kernel",
	"discovery_export_script",
	"discovery_close_kernel",
	"discovery_reconcile_executions",
	"discovery_execution_environment",
	"discovery_execution_receipt",
	"discovery_cancel_execution",
]);
const READONLY_DISCOVERY_TOOLS = new Set([
	"discovery_status",
	"discovery_list_records",
	"discovery_search_records",
]);
const VALID_LAYERS = new Set<MemoryLayer>(["project", "global"]);
const VALID_ACCESS = new Set<MemoryAccess>(["off", "read", "readwrite"]);

export function sha256Text(text: string): string {
	return sha256Hex(text);
}

function splitFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
	const { hasFrontmatter, frontmatter, body } = splitFrontmatterBlock(raw);
	return hasFrontmatter ? { meta: parseFrontmatterYaml(frontmatter), body } : { meta: {}, body };
}

function parseStringList(value: unknown, fallback: string[]): string[] {
	if (Array.isArray(value)) {
		return value.map((item) => String(item).trim()).filter((item) => item.length > 0);
	}
	if (typeof value === "string") {
		return value
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	}
	return [...fallback];
}

function parseMemoryAccess(value: unknown): BotMemoryAccess {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const record = value as Record<string, unknown>;
	const result: BotMemoryAccess = {};
	for (const layer of VALID_LAYERS) {
		const mode = record[layer];
		if (typeof mode === "string" && VALID_ACCESS.has(mode as MemoryAccess)) {
			result[layer] = mode as MemoryAccess;
		}
	}
	return result;
}

function parseCalls(value: unknown, isReview: boolean): "*" | string[] {
	if (isReview) return [];
	if (value === undefined || value === null || value === "*") return "*";
	if (Array.isArray(value)) {
		return value.map((item) => String(item).trim()).filter((item) => item.length > 0);
	}
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed === "*" || trimmed.length === 0) return "*";
		return trimmed
			.split(",")
			.map((item) => item.trim())
			.filter((item) => item.length > 0);
	}
	return "*";
}

function parseSchedule(value: unknown): BotScheduleEntry[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is BotScheduleEntry => Boolean(item) && typeof item === "object");
}

function sanitizeId(raw: string): string {
	const cleaned = raw
		.trim()
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "");
	return cleaned.length > 0 ? cleaned : "unnamed-bot";
}

export interface ParseBotSource {
	sourcePath: string;
	sourceKind: BotSourceKind;
	bundled?: boolean;
}

export function isEgressToolName(toolName: string): boolean {
	const lower = toolName.trim().toLowerCase();
	if (
		[
			"omics_fetch",
			"literature_search",
			"literature_fulltext",
			"research_search_sources",
			"research_read_source",
			"bio_db",
		].includes(lower)
	)
		return true;
	if (lower === "ssh" || lower === "ssh_probe" || lower === "curl" || lower === "wget") return true;
	if (lower === "knowledge_cloud_sync" || lower.startsWith("research_zotero_")) return true;
	return /^(?:web|http|fetch|download)[_-]/u.test(lower);
}

export function botCapabilities(id: string, bot?: Pick<BotDefinition, "capabilities">) {
	const enabled = id.trim().toLowerCase() !== "review";
	return {
		exec: enabled && bot?.capabilities?.exec !== false,
		egress: enabled && bot?.capabilities?.egress !== false,
	};
}

export function parseBotMarkdown(raw: string, source: ParseBotSource): BotDefinition {
	const { meta, body } = splitFrontmatter(raw);
	const stem = basename(source.sourcePath, ".md");
	const explicitId = typeof meta.id === "string" && meta.id.trim().length > 0 ? meta.id.trim() : undefined;
	const id = sanitizeId(explicitId ?? stem);
	const flags = meta.capabilities;
	const capMap =
		flags && typeof flags === "object" && !Array.isArray(flags)
			? (flags as Record<string, unknown>)
			: undefined;
	const capabilities = botCapabilities(id, {
		capabilities: {
			exec: flags === undefined || (capMap !== undefined && (!("exec" in capMap) || capMap.exec === true)),
			egress:
				flags === undefined || (capMap !== undefined && (!("egress" in capMap) || capMap.egress === true)),
		},
	});
	const isReview = !capabilities.exec || !capabilities.egress;
	const name = typeof meta.name === "string" && meta.name.trim().length > 0 ? meta.name.trim() : id;
	const description = typeof meta.description === "string" ? meta.description.trim() : "";
	const rawTools = parseStringList(meta.tools, DEFAULT_READONLY_TOOLS);
	const tools = isReview
		? rawTools.filter((tool) => {
				const lower = tool.toLowerCase();
				if (lower === "*" || lower === "subagent") return false;
				if (!capabilities.exec && isWriteToolName(lower)) return false;
				if (!capabilities.egress && isEgressToolName(lower)) return false;
				return true;
			})
		: rawTools;
	const effectiveTools = isReview && tools.length === 0 ? [...DEFAULT_READONLY_TOOLS] : tools;
	const model =
		typeof meta.model === "string" && meta.model.trim().length > 0 ? meta.model.trim() : undefined;
	const memoryRaw = typeof meta.memory === "string" ? meta.memory.trim() : undefined;
	const memory =
		memoryRaw && VALID_LAYERS.has(memoryRaw as MemoryLayer) ? (memoryRaw as MemoryLayer) : undefined;
	const permission: BotPermission = meta.permission === "full" ? "full" : "ask";
	const enabled = meta.enabled === undefined ? true : Boolean(meta.enabled);
	const bundled = source.bundled ?? source.sourceKind === "bundled";
	return {
		id,
		...(isReview || flags !== undefined ? { capabilities } : {}),
		idDerived: explicitId === undefined,
		name,
		description,
		tools: effectiveTools,
		...(model ? { model } : {}),
		skills: parseStringList(meta.skills, []),
		extensions: parseStringList(meta.extensions, []),
		mcpServers: parseStringList(meta["mcp-servers"] ?? meta.mcpServers, []),
		...(memory ? { memory } : {}),
		memoryAccess: parseMemoryAccess(meta["memory-access"] ?? meta.memoryAccess),
		permission,
		calls: parseCalls(meta.calls, isReview),
		...(typeof meta.avatar === "string" && meta.avatar.trim() ? { avatar: meta.avatar.trim() } : {}),
		schedule: parseSchedule(meta.schedule),
		enabled,
		prompt: body,
		sourceKind: source.sourceKind,
		sourcePath: source.sourcePath,
		sha256: sha256Text(raw),
		bundled,
		bundledVerified: bundled,
	};
}

export function isWriteToolName(toolName: string): boolean {
	const lower = toolName.trim().toLowerCase();
	if (WRITE_TOOL_NAMES.has(lower)) return true;
	if (lower.startsWith("discovery_") && !READONLY_DISCOVERY_TOOLS.has(lower)) return true;
	return false;
}
