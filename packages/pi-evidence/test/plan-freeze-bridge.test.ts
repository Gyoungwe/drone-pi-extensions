import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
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

it("fails closed on pi-bots:plan.freeze/v1 before session_start and after session_switch to untrusted", async () => {
	const trustedWs = mkdtempSync(join(tmpdir(), "pi-evidence-trusted-"));
	const untrustedWs = mkdtempSync(join(tmpdir(), "pi-evidence-switched-untrusted-"));
	tempDirs.push(trustedWs, untrustedWs);
	const host = createBusPi();
	registerPiEvidenceCapture(host.pi);

	const emitFreeze = async (studyId = "study-1", cardId = "card-1") => {
		const replies: unknown[] = [];
		host.pi.events.emit(PLAN_FREEZE_BRIDGE_TOPIC, {
			v: 1,
			planId: "plan-1",
			ticketId: "T1",
			approvedBy: "owner",
			card: {
				cardId,
				studyId,
				domain: "general",
				parameters: [{ name: "alpha", selectedValue: 0.05 }],
			},
			reply: (value: unknown) => {
				replies.push(value);
			},
		});
		return replies.length > 0 ? ((await replies[0]) as { ok: boolean; error?: string }) : null;
	};

	// Before session_start: must fail closed instead of falling back to process.cwd().
	const beforeStart = await emitFreeze();
	expect(beforeStart?.ok).toBe(false);
	expect(beforeStart?.error).toMatch(/untrusted|unavailable/i);

	// Switch from trusted workspace to untrusted workspace: cancelled switch keeps context, completed switch updates it.
	host.emitHook("session_start", {}, {
		cwd: trustedWs,
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext);
	host.emitHook("session_before_switch", {}, {});
	const afterCancelledSwitch = await emitFreeze("study-cancelled", "card-cancelled");
	expect(afterCancelledSwitch?.ok).toBe(true);

	host.emitHook("session_start", { reason: "resume" }, {
		cwd: untrustedWs,
		isProjectTrusted: () => false,
	} as unknown as ExtensionContext);
	const afterSwitch = await emitFreeze("study-after", "card-after");
	expect(afterSwitch?.ok).toBe(false);
	expect(afterSwitch?.error).toContain("untrusted");

	// On session_shutdown, listener is unsubscribed.
	host.emitHook("session_shutdown", {}, {});
	const afterShutdown = await emitFreeze();
	expect(afterShutdown).toBeNull();
});

it("preserves exact cwd with trailing space without trimming to a sibling directory", async () => {
	const root = mkdtempSync(join(tmpdir(), "pi-evidence-space-"));
	const sibling = join(root, "proj");
	const trailingSpace = join(root, "proj ");
	mkdirSync(sibling, { recursive: true });
	mkdirSync(trailingSpace, { recursive: true });
	tempDirs.push(root);
	const host = createBusPi();
	registerPiEvidenceCapture(host.pi);
	host.emitHook("session_start", {}, {
		cwd: trailingSpace,
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext);

	const replies: unknown[] = [];
	host.pi.events.emit(PLAN_FREEZE_BRIDGE_TOPIC, {
		v: 1,
		planId: "plan-space",
		ticketId: "T1",
		approvedBy: "owner",
		card: {
			cardId: "card-space",
			studyId: "study-space",
			domain: "general",
			parameters: [{ name: "alpha", selectedValue: 0.05 }],
		},
		reply: (value: unknown) => {
			replies.push(value);
		},
	});
	const settled = (await replies[0]) as { ok: boolean; planPath?: string };
	expect(settled.ok).toBe(true);
	expect(settled.planPath).toContain("proj /");
	expect(existsSync(join(sibling, ".pi/plans/study-space/card-space.frozen.json"))).toBe(false);
});

it("rejects path traversal slugs and symlink escape under .pi/plans on pi-bots:plan.freeze/v1", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "pi-evidence-traversal-"));
	const outside = mkdtempSync(join(tmpdir(), "pi-evidence-outside-"));
	tempDirs.push(workspace, outside);
	const host = createBusPi();
	registerPiEvidenceCapture(host.pi);
	host.emitHook("session_start", {}, {
		cwd: workspace,
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext);

	const emitCard = async (studyId: string, cardId: string) => {
		const replies: unknown[] = [];
		host.pi.events.emit(PLAN_FREEZE_BRIDGE_TOPIC, {
			v: 1,
			planId: "plan-1",
			ticketId: "T1",
			approvedBy: "owner",
			card: {
				cardId,
				studyId,
				domain: "general",
				parameters: [{ name: "alpha", selectedValue: 0.05 }],
			},
			reply: (value: unknown) => {
				replies.push(value);
			},
		});
		return (await replies[0]) as { ok: boolean; error?: string };
	};

	for (const [studyId, cardId] of [
		["../escape", "card-1"],
		["study-1", "../../evil"],
		["..", "card-1"],
		["study/nested", "card-1"],
	] as const) {
		const res = await emitCard(studyId, cardId);
		expect(res.ok).toBe(false);
		expect(res.error).toMatch(/traversal|unsafe/i);
	}

	// Symlink escape: .pi/plans points outside trusted workspace.
	mkdirSync(join(workspace, ".pi"), { recursive: true });
	symlinkSync(outside, join(workspace, ".pi", "plans"));
	const symRes = await emitCard("study-ok", "card-ok");
	expect(symRes.ok).toBe(false);
	expect(existsSync(join(outside, "study-ok", "card-ok.frozen.json"))).toBe(false);
});

it("blocks untrusted disk reads on verifyDiskFiles=true and partial replay outputs", async () => {
	const host = createBusPi();
	registerPiEvidence(host.pi);
	const untrustedCtx = { cwd: process.cwd(), isProjectTrusted: () => false } as unknown as ExtensionContext;

	const manifestTool = host.tools.get("evidence_validate_manifest");
	if (!manifestTool) throw new Error("missing manifest tool");
	const manifestRes = await manifestTool.execute(
		"call-m",
		{ manifest: { entries: [] }, verifyDiskFiles: true },
		undefined,
		undefined,
		untrustedCtx,
	);
	expect(manifestRes.details).toMatchObject({
		ok: false,
		untrustedWorkspace: true,
		code: "WORKSPACE_UNTRUSTED",
	});

	const replayTool = host.tools.get("evidence_verify_replay");
	if (!replayTool) throw new Error("missing replay tool");
	const replayRes = await replayTool.execute(
		"call-r",
		{ checkpoint: {}, outputs: [{ path: "secret.txt" }] },
		undefined,
		undefined,
		untrustedCtx,
	);
	expect(replayRes.details).toMatchObject({
		ok: false,
		untrustedWorkspace: true,
		code: "WORKSPACE_UNTRUSTED",
	});
});
