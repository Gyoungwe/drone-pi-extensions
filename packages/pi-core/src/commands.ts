import { readFileSync } from "node:fs";
import { type ExtensionAPI, type ExtensionCommandContext, VERSION } from "@earendil-works/pi-coding-agent";
import { readCoreSettings } from "./settings.js";

function readPackageVersion(): string {
	const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
	const parsed = JSON.parse(raw) as { version?: unknown };
	if (typeof parsed.version !== "string" || !parsed.version.trim()) {
		throw new Error("@gyoungwe/pi-core package.json is missing a valid version");
	}
	return parsed.version;
}

/** Report schema of `/pi-core-doctor` and `/pi-core-example` (README "Commands"). v2: renamed commands. */
export const COMMAND_SCHEMA_VERSION = 2 as const;
export const PI_CORE_PACKAGE_VERSION: string = readPackageVersion();
export const PI_HOST_RANGE = ">=1.1.0 <2.0.0" as const;

/** `/drone-doctor` and `/drone-example` stay as aliases until pi-core 2.0. */
const COMMANDS = { doctor: "pi-core-doctor", example: "pi-core-example" } as const;
const LEGACY_COMMANDS = { doctor: "drone-doctor", example: "drone-example" } as const;

const CORE_TOOLS = ["ask_user", "todo", "memory_save"] as const;

export type ExampleKind = "knowledge" | "research" | "analysis" | "evidence";
type KnowledgeStatus = "configured" | "unconfigured" | "unknown";
type Profile = { title: string; steps: readonly string[]; requiredTools: readonly string[]; package: string };

const EXAMPLE_PROFILES: Record<ExampleKind, Profile & { requiresContainer?: boolean }> = {
	knowledge: {
		title: "Knowledge Vault example",
		steps: ["check the local Vault", "search local knowledge", "cite the retrieved note paths"],
		requiredTools: ["knowledge_status", "knowledge_search"],
		package: "pi-knowledge",
	},
	research: {
		title: "Evidence-gated local research example",
		steps: ["inspect local knowledge", "read at least two sources", "answer with source receipts"],
		requiredTools: ["research_search_sources", "research_read_source", "research_answer_sources"],
		package: "pi-research",
	},
	analysis: {
		title: "Analysis readiness example",
		requiresContainer: true,
		steps: [
			"list compatible analysis adapters",
			"assess input readiness",
			"report missing data before execution",
		],
		requiredTools: ["analysis_list_adapters", "analysis_assess_readiness"],
		package: "pi-analysis",
	},
	evidence: {
		title: "Evidence validation example",
		steps: ["validate an artifact manifest", "validate an evidence capsule", "verify replay metadata"],
		requiredTools: ["evidence_validate_manifest", "evidence_validate_capsule", "evidence_verify_replay"],
		package: "pi-evidence",
	},
};

type CheckStatus = "pass" | "blocked" | "incompatible" | "unknown";

export interface DoctorReport {
	schemaVersion: typeof COMMAND_SCHEMA_VERSION;
	command: typeof COMMANDS.doctor;
	status: CheckStatus;
	plugin: { name: "@gyoungwe/pi-core"; version: string; piRange: string };
	host: { version: string; source: string };
	checks: Array<{ id: string; status: CheckStatus; detail: string; missing?: string[] }>;
	commands: string[];
	tools: string[];
	next: string | null;
}

export interface ExampleReport {
	schemaVersion: typeof COMMAND_SCHEMA_VERSION;
	command: typeof COMMANDS.example;
	example: ExampleKind;
	status: "unconfigured" | "needs-data" | "needs-container" | "blocked" | "ready" | "started";
	mode: "preview" | "run";
	title: string;
	steps: string[];
	requiredTools: string[];
	missingTools: string[];
	next: string;
	question?: string;
}

type Registry = Partial<Pick<ExtensionAPI, "getAllTools" | "getCommands">>;

function snapshot(pi: Registry): { tools: string[]; commands: string[] } {
	const tools = (pi.getAllTools?.() ?? []).map((tool) => tool.name);
	const commands = (pi.getCommands?.() ?? []).map((command) => command.name);
	return { tools: [...new Set(tools)].sort(), commands: [...new Set(commands)].sort() };
}

function isSupportedPiHost(version: string): boolean {
	const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(version.trim());
	return !!match && Number(match[1]) === 1 && Number(match[2]) >= 1;
}

export function buildDoctorReport(pi: Registry, hostVersion: string = VERSION): DoctorReport {
	const current = snapshot(pi);
	const missingTools = CORE_TOOLS.filter((name) => !current.tools.includes(name));
	const missingCommands = Object.values(COMMANDS).filter((name) => !current.commands.includes(name));
	const compatible = isSupportedPiHost(hostVersion);
	const checks: DoctorReport["checks"] = [
		{
			id: "core-tools",
			status: missingTools.length ? "blocked" : "pass",
			detail: missingTools.length ? "pi-core tools are missing" : "all pi-core tools are registered",
			...(missingTools.length ? { missing: missingTools } : {}),
		},
		{
			id: "pi-core-commands",
			status: missingCommands.length ? "blocked" : "pass",
			detail: missingCommands.length
				? "pi-core commands are missing"
				: "doctor and example commands are registered",
			...(missingCommands.length ? { missing: missingCommands } : {}),
		},
		{
			id: "pi-host-version",
			status: compatible ? "pass" : "incompatible",
			detail: compatible
				? `resolved Pi host ${hostVersion}`
				: `Pi host ${hostVersion} is outside ${PI_HOST_RANGE}`,
		},
	];
	const blocked = checks.some((check) => check.status === "blocked");
	return {
		schemaVersion: COMMAND_SCHEMA_VERSION,
		command: COMMANDS.doctor,
		status: blocked ? "blocked" : compatible ? "pass" : "incompatible",
		plugin: { name: "@gyoungwe/pi-core", version: PI_CORE_PACKAGE_VERSION, piRange: PI_HOST_RANGE },
		host: { version: hostVersion, source: "pi-coding-agent" },
		checks,
		commands: current.commands,
		tools: current.tools,
		next: blocked
			? "安装或重新加载缺失的扩展后重试 /pi-core-doctor"
			: compatible
				? null
				: `升级 Pi 到 ${PI_HOST_RANGE} 后重试 /pi-core-doctor`,
	};
}

interface ExampleOptions {
	example?: ExampleKind;
	knowledgeStatus?: KnowledgeStatus;
	containerAvailable?: boolean;
}

function exampleStatus(
	missingTools: number,
	knowledge: KnowledgeStatus | undefined,
	container: boolean,
	run: boolean,
	question: boolean,
): ExampleReport["status"] {
	if (missingTools) return "blocked";
	if (knowledge === "unconfigured") return "unconfigured";
	if (knowledge === "unknown") return "needs-data";
	if (!container) return "needs-container";
	if (!question) return "needs-data";
	return run ? "started" : "ready";
}

function exampleNext(
	example: ExampleKind,
	status: ExampleReport["status"],
	profile: Profile,
	knowledge?: KnowledgeStatus,
) {
	if (status === "blocked") return `安装并启用 ${profile.package} 后重试 /pi-core-example ${example}`;
	if (status === "needs-container")
		return "在 pi-core.containerRuntime 登记一个容器运行时后重试 /pi-core-example analysis";
	if (status === "unconfigured")
		return "先在 pi-knowledge.dir 配置本地 Vault，再重试 /pi-core-example knowledge";
	if (knowledge === "unknown") return "无法确认本地 Vault 状态；检查 pi-knowledge 后重试";
	if (status === "started") return `${profile.title} 已排队；等待真实回执`;
	if (status === "ready") return `运行 /pi-core-example ${example} --run <问题> 开始只读示例`;
	return `提供一个问题：/pi-core-example ${example} --run <问题>`;
}

export function buildExampleReport(
	pi: Registry,
	mode: ExampleReport["mode"] = "preview",
	question?: string,
	options: ExampleOptions = {},
): ExampleReport {
	const example = options.example ?? "research";
	const profile = EXAMPLE_PROFILES[example];
	const current = snapshot(pi);
	const missingTools = profile.requiredTools.filter((name) => !current.tools.includes(name));
	const knowledge = example === "knowledge" ? (options.knowledgeStatus ?? "unconfigured") : undefined;
	const container = !profile.requiresContainer || options.containerAvailable === true;
	const status = exampleStatus(missingTools.length, knowledge, container, mode === "run", !!question?.trim());
	return {
		schemaVersion: COMMAND_SCHEMA_VERSION,
		command: COMMANDS.example,
		example,
		status,
		mode,
		title: profile.title,
		steps: [...profile.steps],
		requiredTools: [...profile.requiredTools],
		missingTools,
		next: exampleNext(example, status, profile, knowledge),
		...(question?.trim() ? { question: question.trim() } : {}),
	};
}

export function parseExampleArgs(args: string): {
	mode: ExampleReport["mode"];
	example: ExampleKind;
	question?: string;
} {
	const tokens = args.trim().split(/\s+/).filter(Boolean);
	const mode: ExampleReport["mode"] = tokens.includes("--run") ? "run" : "preview";
	const remaining = tokens.filter((token) => token !== "--run");
	const candidate = remaining[0]?.toLowerCase();
	const known = !!candidate && Object.hasOwn(EXAMPLE_PROFILES, candidate);
	if (known) remaining.shift();
	const question = remaining.join(" ").trim();
	return {
		mode,
		example: known ? (candidate as ExampleKind) : "research",
		...(question ? { question } : {}),
	};
}

/** pi-knowledge answers `pi-knowledge:read` with its overview; without an answer the state is unknown. */
async function knowledgeStatus(pi: ExtensionAPI): Promise<KnowledgeStatus> {
	const replies: unknown[] = [];
	pi.events.emit("pi-knowledge:read", {
		v: 1,
		kind: "overview",
		reply: (value: unknown) => replies.push(value),
	});
	if (replies.length !== 1) return "unknown";
	const state = ((await replies[0]) as { state?: unknown } | null)?.state;
	return state === "bound" ? "configured" : state === "unconfigured" ? "unconfigured" : "unknown";
}

function emitReport(
	report: DoctorReport | ExampleReport,
	ctx: ExtensionCommandContext,
	legacy?: string,
): void {
	const message = JSON.stringify(report);
	if (ctx.mode === "print" || ctx.mode === "json") console.log(message);
	else {
		const warn = ["blocked", "unconfigured", "needs-container", "incompatible"].includes(report.status);
		ctx.ui.notify(message, warn ? "warning" : "info");
	}
	if (legacy)
		ctx.ui.notify(`/${legacy} is renamed to /${report.command} and goes away in pi-core 2.0.`, "warning");
}

async function runExample(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext, legacy?: string) {
	const parsed = parseExampleArgs(args);
	const report = buildExampleReport(pi, parsed.mode, parsed.question, {
		example: parsed.example,
		knowledgeStatus: parsed.example === "knowledge" ? await knowledgeStatus(pi) : undefined,
		containerAvailable: readCoreSettings(pi.getSettings()).containerRuntime !== null,
	});
	if (report.status === "started")
		pi.sendUserMessage(
			`Run a read-only ${report.example} example for this question: ${parsed.question}\nUse local evidence first, preserve source URIs and hashes, and report blocked/unknown states instead of guessing.`,
			{ deliverAs: "followUp" },
		);
	emitReport(report, ctx, legacy);
}

/** `/pi-core-doctor` and `/pi-core-example`, plus their pre-1.0 names as warned aliases. */
export function registerCoreCommands(pi: ExtensionAPI): void {
	for (const [name, legacy] of [
		[COMMANDS.doctor, undefined],
		[LEGACY_COMMANDS.doctor, LEGACY_COMMANDS.doctor],
	] as const)
		pi.registerCommand(name, {
			description: `Check the resolved Pi host and pi-core tools${legacy ? " (old name of /pi-core-doctor)" : ""}`,
			handler: async (_args, ctx) => emitReport(buildDoctorReport(pi), ctx, legacy),
		});
	for (const [name, legacy] of [
		[COMMANDS.example, undefined],
		[LEGACY_COMMANDS.example, LEGACY_COMMANDS.example],
	] as const)
		pi.registerCommand(name, {
			description: `Preview or start a read-only knowledge, research, analysis or evidence example${legacy ? " (old name of /pi-core-example)" : ""}`,
			handler: (args, ctx) => runExample(pi, args, ctx, legacy),
		});
}
