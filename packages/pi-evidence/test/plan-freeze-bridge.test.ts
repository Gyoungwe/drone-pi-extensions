import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it } from "vitest";
import registerPiEvidenceCapture, { PLAN_FREEZE_BRIDGE_TOPIC } from "../src/extension.js";
import registerPiEvidence from "../src/index.readonly.js";
import { validateFrozenAnalysisPlan } from "../src/study-plan.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

function createBusPi() {
	const eventListeners = new Map<string, Array<(payload: unknown) => void>>();
	const hookListeners = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const tools = new Map<string, ToolDefinition>();
	const pi = {
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			const list = hookListeners.get(event) ?? [];
			list.push(handler);
			hookListeners.set(event, list);
		},
		events: {
			on(topic: string, handler: (payload: unknown) => void) {
				const list = eventListeners.get(topic) ?? [];
				list.push(handler);
				eventListeners.set(topic, list);
				return () => {
					const next = (eventListeners.get(topic) ?? []).filter((fn) => fn !== handler);
					eventListeners.set(topic, next);
				};
			},
			emit(topic: string, payload: unknown) {
				for (const fn of eventListeners.get(topic) ?? []) fn(payload);
			},
		},
	};
	return {
		pi: pi as unknown as ExtensionAPI,
		tools,
		emitHook(name: string, event: unknown, ctx: unknown) {
			for (const fn of hookListeners.get(name) ?? []) fn(event, ctx);
		},
	};
}

it("persists a real frozen analysis plan to disk when pi-bots:plan.freeze/v1 is emitted", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "pi-evidence-freeze-"));
	tempDirs.push(workspace);
	const host = createBusPi();
	registerPiEvidenceCapture(host.pi);
	host.emitHook("session_start", {}, {
		cwd: workspace,
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext);

	const replies: unknown[] = [];
	host.pi.events.emit(PLAN_FREEZE_BRIDGE_TOPIC, {
		v: 1,
		planId: "plan-scrna-1",
		ticketId: "T2",
		approvedBy: "pi-owner",
		card: {
			cardId: "card-norm-1",
			studyId: "pbmc_study",
			domain: "scrna",
			parameters: [
				{
					name: "resolution",
					paperValue: 0.8,
					selectedValue: 0.6,
					diffReasonCode: "qc_adjustment",
					excerpt: { sourcePath: "papers/pbmc.pdf", page: 3 },
				},
			],
		},
		reply: (value: unknown) => {
			replies.push(value);
		},
	});

	expect(replies).toHaveLength(1);
	const settled = (await replies[0]) as {
		ok: boolean;
		planId: string;
		path: string;
		planPath: string;
		sha256: string;
		planSha256: string;
		plan: { studyId: string };
	};
	expect(settled.ok).toBe(true);
	expect(settled.planId).toBe("plan-scrna-1");
	expect(settled.path).toBe(settled.planPath);
	expect(settled.sha256).toBe(settled.planSha256);
	expect(existsSync(settled.planPath)).toBe(true);

	const diskJson = JSON.parse(readFileSync(settled.planPath, "utf8")) as unknown;
	const validated = validateFrozenAnalysisPlan(diskJson, settled.planSha256);
	expect(validated.studyId).toBe("pbmc_study");
});

it("fails closed on pi-bots:plan.freeze/v1 when the workspace is untrusted", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "pi-evidence-untrusted-"));
	tempDirs.push(workspace);
	const host = createBusPi();
	registerPiEvidenceCapture(host.pi);
	host.emitHook("session_start", {}, {
		cwd: workspace,
		isProjectTrusted: () => false,
	} as unknown as ExtensionContext);

	const replies: unknown[] = [];
	host.pi.events.emit(PLAN_FREEZE_BRIDGE_TOPIC, {
		v: 1,
		planId: "plan-1",
		ticketId: "T1",
		approvedBy: "owner",
		card: {
			cardId: "card-1",
			studyId: "study-1",
			domain: "general",
			parameters: [{ name: "alpha", selectedValue: 0.05 }],
		},
		reply: (value: unknown) => {
			replies.push(value);
		},
	});

	const settled = (await replies[0]) as { ok: boolean; error?: string };
	expect(settled.ok).toBe(false);
	expect(settled.error).toContain("untrusted");
});

it("returns structured untrusted guidance when read-only validator receives a workspace path", async () => {
	const host = createBusPi();
	registerPiEvidence(host.pi);
	const tool = host.tools.get("evidence_validate_analysis_plan");
	expect(tool).toBeDefined();
	if (!tool) throw new Error("missing tool");
	const res = await tool.execute(
		"call-1",
		{ planPath: ".pi/plans/study-v1.analysis-plan.json" },
		undefined,
		undefined,
		{ cwd: process.cwd(), isProjectTrusted: () => false } as unknown as ExtensionContext,
	);
	const details = res.details as { ok: boolean; untrustedWorkspace?: boolean; code?: string };
	expect(details.ok).toBe(false);
	expect(details.untrustedWorkspace).toBe(true);
	expect(details.code).toBe("WORKSPACE_UNTRUSTED");
});
