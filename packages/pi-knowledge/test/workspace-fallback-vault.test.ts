import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import piKnowledgeReadOnly from "../src/index.readonly.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

interface ToolResultDetails {
	readonly status?: string;
	readonly mode?: string;
	readonly noteCount?: number;
	readonly roots?: readonly string[];
	readonly hint?: string;
	readonly local?: { readonly status?: string; readonly mode?: string };
	readonly hits?: ReadonlyArray<{ readonly path: string; readonly title: string; readonly text: string }>;
}

function registerReadOnly(agentDir: string): Map<string, ToolDefinition> {
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const tools = new Map<string, ToolDefinition>();
	const pi = {
		events: { on: () => () => undefined, emit: () => undefined },
		on: () => undefined,
		appendEntry: () => undefined,
		getSettings: () => ({}),
		getCommands: () => [],
		sendMessage: async () => undefined,
		sendUserMessage: async () => undefined,
		registerTool(def: ToolDefinition) {
			tools.set(def.name, def);
		},
		registerCommand: () => undefined,
	} as unknown as ExtensionAPI;
	try {
		piKnowledgeReadOnly(pi);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
	return tools;
}

async function execTool(
	tools: Map<string, ToolDefinition>,
	name: string,
	params: Record<string, unknown>,
	ctx: { cwd: string; sessionId: string; isProjectTrusted: () => boolean },
): Promise<ToolResultDetails> {
	const tool = tools.get(name);
	if (!tool) throw new Error(`Missing tool ${name}`);
	const res = await tool.execute(
		`${name}-call`,
		params as never,
		new AbortController().signal,
		() => undefined,
		ctx as never,
	);
	return res.details as ToolResultDetails;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("B8 workspace-local fallback knowledge vault", () => {
	it("stays unconfigured on an empty workspace without local knowledge directories", async () => {
		const agentDir = await makeTempDir("pi-knowledge-b8-agent-");
		const cwd = await makeTempDir("pi-knowledge-b8-empty-");
		const tools = registerReadOnly(agentDir);
		const ctx = { cwd, sessionId: "b8-empty", isProjectTrusted: () => true };

		const status = await execTool(tools, "knowledge_status", {}, ctx);
		expect(status.status).toBe("unconfigured");

		const search = await execTool(tools, "knowledge_search", { query: "TP53" }, ctx);
		expect(search.local?.status).toBe("unconfigured");
		expect(search.hits).toEqual([]);
	});

	it("searches trusted workspace-local .drone/knowledge and notes markdown cards when no Vault is bound", async () => {
		const agentDir = await makeTempDir("pi-knowledge-b8-agent-");
		const cwd = await makeTempDir("pi-knowledge-b8-local-");
		await mkdir(join(cwd, ".drone", "knowledge"), { recursive: true });
		await mkdir(join(cwd, "notes"), { recursive: true });
		await writeFile(
			join(cwd, ".drone", "knowledge", "tp53-card.md"),
			"---\ntitle: TP53 Drug Response\n---\n# TP53 Drug Response\n\nDESeq2 showed log2FC=2.41 and padj=1.2e-6 after lane batch adjustment.\n",
			"utf8",
		);
		await writeFile(
			join(cwd, "notes", "qc-pitfall.md"),
			"# Batch QC Pitfall\n\nUnadjusted lane covariate masks TP53 activation.\n",
			"utf8",
		);

		const tools = registerReadOnly(agentDir);
		const trustedCtx = { cwd, sessionId: "b8-local", isProjectTrusted: () => true };
		const status = await execTool(tools, "knowledge_status", {}, trustedCtx);
		expect(status.status).toBe("configured");
		expect(status.mode).toBe("workspace-local");
		expect(status.noteCount).toBe(2);
		expect(status.roots).toEqual([".drone/knowledge", "notes"]);
		expect(typeof status.hint).toBe("string");

		const search = await execTool(
			tools,
			"knowledge_search",
			{ query: "TP53 log2FC=2.41", limit: 5 },
			trustedCtx,
		);
		expect(search.mode).toBe("workspace-local");
		expect(search.local?.status).toBe("searched");
		expect(search.hits?.length).toBe(2);
		expect(search.hits?.[0]?.path).toBe(".drone/knowledge/tp53-card.md");
		expect(search.hits?.[0]?.text).toContain("log2FC=2.41");

		const untrustedStatus = await execTool(
			tools,
			"knowledge_status",
			{},
			{
				cwd,
				sessionId: "b8-untrusted",
				isProjectTrusted: () => false,
			},
		);
		expect(untrustedStatus.status).toBe("unconfigured");
	});
});
