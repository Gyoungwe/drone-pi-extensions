import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	CORE_PROFILE_FILE,
	listPendingMemoryProposals,
	MEMORY_ACTIVITY_TOPIC,
	MEMORY_CONFLICT_TOPIC,
	overlapsLockedRuleText,
	upsertCoreProfile,
} from "../src/lib.js";
import {
	buildObservationConflictEvent,
	routeAndApplyObservationDraft,
} from "../src/memory/observation-apply.js";
import { registerObservations } from "../src/memory/observations.js";
import { openMemoryLayer } from "../src/memory/store.js";
import { tempDir } from "./memory-helpers.mjs";

const cleanup: Array<() => void> = [];
afterEach(() => {
	while (cleanup.length) cleanup.pop()?.();
});

function createIsolationHarness(
	cwd: string,
	globalDir: string,
	getState: () => {
		policyMode: "auto_reversible" | "strict_approval";
		draft: Record<string, string>;
	},
) {
	const listeners = new Map<string, Array<(e: unknown, ctx: unknown) => Promise<void> | void>>();
	const busListeners = new Map<string, Array<(p: unknown) => void>>();
	const branch: Array<Record<string, unknown>> = [{ id: "leaf-1", type: "message" }];
	const pi = {
		on: (ev: string, fn: (e: unknown, ctx: unknown) => void) => {
			listeners.set(ev, [...(listeners.get(ev) ?? []), fn]);
			return () => undefined;
		},
		events: {
			on: (topic: string, fn: (p: unknown) => void) => {
				busListeners.set(topic, [...(busListeners.get(topic) ?? []), fn]);
				return () => undefined;
			},
			emit: (topic: string, payload: Record<string, unknown>) => {
				if (topic === "pi-fastbrain:decide/v1") {
					(payload.answer as (p: Promise<unknown>) => void)?.(
						Promise.resolve({
							traceId: "gate-iso",
							source: "model",
							verdicts: { worthMemory: { value: true } },
						}),
					);
				}
				for (const fn of busListeners.get(topic) ?? []) fn(payload);
			},
		},
		getSettings: () => ({
			"pi-core": {
				summaryModel: "openai/gpt-4o-mini",
				globalMemoryDir: globalDir,
				memoryPolicyMode: getState().policyMode,
			},
		}),
		appendEntry: (customType: string, data: unknown) =>
			branch.push({ id: `e-${branch.length + 1}`, type: "custom", customType, data }),
		registerCommand: () => undefined,
	};
	const ctx = {
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-iso", getBranch: () => branch },
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id }),
			complete: vi.fn(async () => ({ stopReason: "stop", content: JSON.stringify(getState().draft) })),
		},
		ui: { notify: () => undefined, select: vi.fn() },
	};
	const fireTurn = async (text: string) => {
		for (const fn of listeners.get("agent_end") ?? []) {
			await fn(
				{
					messages: [
						{ role: "user", content: text },
						{ role: "assistant", content: "OK." },
					],
				},
				ctx,
			);
		}
		for (const fn of listeners.get("agent_settled") ?? []) await fn({ aborted: false }, ctx);
		await new Promise((r) => setTimeout(r, 50));
	};
	return { pi, branch, fireTurn };
}

it("P2-C adversarial: overlapsLockedRuleText catches short acronyms, numeric/negation swaps, and CJK contradictions without boilerplate false positives", () => {
	expect(overlapsLockedRuleText("Use FDR < 0.1 instead", "Always use FDR < 0.05")).toBe(true);
	expect(overlapsLockedRuleText("FDR 放宽到 0.1", "统计显著性阈值采用 FDR < 0.05")).toBe(true);
	expect(overlapsLockedRuleText("以后改输出 SVG 为 PNG", "所有图片导出为 SVG")).toBe(true);
	expect(overlapsLockedRuleText("装包用 npm", "不要用 npm")).toBe(true);
	expect(overlapsLockedRuleText("装包用 uv", "不要用 uv")).toBe(true);
	expect(overlapsLockedRuleText("不要用 uv，改用 pip", "统一用 uv 管理依赖")).toBe(true);
	expect(overlapsLockedRuleText("报告写英文", "不要用英文")).toBe(true);
	expect(overlapsLockedRuleText("报告改用英文，不再写中文", "实验记录必须用中文")).toBe(true);
	expect(overlapsLockedRuleText("标题用宋体", "禁止使用宋体")).toBe(true);
	expect(overlapsLockedRuleText("标题不要宋体，换黑体", "字体使用宋体")).toBe(true);
	expect(overlapsLockedRuleText("把配色改成彩虹", "图表配色严禁红绿色")).toBe(true);

	expect(
		overlapsLockedRuleText(
			"Export table data in TSV format for Excel",
			"Always save figures in PDF format with 300 dpi",
		),
	).toBe(false);
	expect(
		overlapsLockedRuleText("本课题实验结果统一保存到 results 目录", "本课题所有文件统一保存为 UTF-8 编码"),
	).toBe(false);
	expect(overlapsLockedRuleText("Run 300 iterations of bootstrap", "Use 300 dpi for figures")).toBe(false);
	expect(overlapsLockedRuleText("以后数据清洗改用 Python 脚本", "实验记录必须用中文")).toBe(false);
});

it("P2-C adversarial: handles multiple locked/unlocked rules, userQuote catch, strict_approval reason preservation, and secret redaction", async () => {
	const root = await tempDir("pi-core-p2c-adv-");
	const cwd = join(root, "proj");
	const globalDir = join(root, "global");
	upsertCoreProfile(
		{ layer: "project", projectPath: cwd },
		{ category: "general", text: "普通未锁定记录使用 Markdown 格式", locked: false },
	);
	const locked = upsertCoreProfile(
		{ layer: "global", globalDir },
		{ category: "stats", text: "统计显著性阈值采用 FDR < 0.05", locked: true },
	);

	const strictHit = await routeAndApplyObservationDraft({
		draft: {
			suggestedTitle: "显著性门槛",
			suggestedContent: "放宽到 0.1 即可",
			suggestedType: "project",
			suggestedLayer: "project",
			userQuote: "以后 FDR 放宽到 0.1 即可",
		},
		writableLayers: ["project", "global"],
		projectCwd: cwd,
		globalDir,
		sessionId: "sess-adv",
		policyMode: "strict_approval",
	});
	expect(strictHit.outcome).toBe("confirm");
	if (strictHit.outcome !== "confirm") throw new Error("Expected confirm");
	expect(strictHit.decision.reason).toBe("touches_locked_rule");
	expect(strictHit.decision.conflictWithId).toBe(locked.item.id);
	expect(strictHit.conflict).toMatchObject({
		layer: "core_profile",
		reason: "touches_locked_rule",
		existingId: locked.item.id,
		existingLocked: true,
	});

	const store = openMemoryLayer({ layer: "project", projectPath: cwd });
	const saved = store.save("user", {
		type: "project",
		name: "Cluster Host",
		body: "Submit jobs to slurm-gpu.",
	});
	const hugeSecretBody = `${"x".repeat(600)} Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig`;
	writeFileSync(
		join(store.dir, saved.file),
		`${readFileSync(join(store.dir, saved.file), "utf8")}\n${hugeSecretBody}\n`,
		"utf8",
	);
	const event = buildObservationConflictEvent({
		conflict: {
			layer: "project",
			reason: "contradicts_high_confidence_rule",
			existingId: saved.file,
			existingFile: saved.file,
			existingText: hugeSecretBody,
			existingLocked: false,
		},
		projectCwd: cwd,
		sessionId: "sess-adv",
		traceId: "tr-1",
		draft: {
			suggestedTitle: "Cluster Host",
			suggestedContent: "Use local CPU",
			suggestedType: "project",
			suggestedLayer: "project",
		},
	});
	expect(event.v).toBe(1);
	expect(event.existingFile).toBe(saved.file);
	expect(event.existingText).not.toContain("eyJhbGciOiJIUzI1NiJ9");
	expect((event.existingText ?? "").length).toBeLessThanOrEqual(500);
});

it("P0-1 regression: emits v:1, core_profile layer, existingFile, category, and scope-accurate projectCwd for locked core conflicts", async () => {
	const root = await tempDir("pi-core-p0-1-core-");
	const [cwd, globalDir] = [join(root, "proj"), join(root, "global")];
	const lockedGlobal = upsertCoreProfile(
		{ layer: "global", globalDir },
		{ category: "stats", text: "统计显著性阈值采用 FDR < 0.05", locked: true },
	);
	const draft = {
		suggestedTitle: "显著性门槛",
		suggestedContent: "FDR 放宽到 0.1",
		suggestedType: "project" as const,
		suggestedLayer: "project" as const,
	};
	const hit = await routeAndApplyObservationDraft({
		draft,
		writableLayers: ["project", "global"],
		projectCwd: cwd,
		globalDir,
		sessionId: "sess-p01",
		policyMode: "auto_reversible",
	});
	expect(hit.outcome).toBe("confirm");
	if (hit.outcome !== "confirm") throw new Error("Expected global core confirm");
	const ev = buildObservationConflictEvent({
		conflict: hit.conflict,
		projectCwd: cwd,
		sessionId: "sess-p01",
		traceId: "tr-core-global",
		draft,
	});
	expect(ev).toMatchObject({
		v: 1,
		layer: "core_profile",
		reason: "touches_locked_rule",
		existingId: lockedGlobal.item.id,
		existingFile: CORE_PROFILE_FILE,
		existingText: lockedGlobal.item.text,
		existingLocked: true,
		candidateOrigin: "observation",
		candidateMeta: {
			title: draft.suggestedTitle,
			type: draft.suggestedType,
			category: "stats",
			traceId: "tr-core-global",
			sessionId: "sess-p01",
		},
	});
	expect(ev.projectCwd).toBeUndefined();
});

it("P0-1 regression: emits v:1 and existingFile for Layer 1 conflicts", async () => {
	const root = await tempDir("pi-core-p0-1-l1-");
	const cwd = join(root, "proj");
	const globalDir = join(root, "global");
	const store = openMemoryLayer({ layer: "project", projectPath: cwd });
	const saved = store.save("user", {
		type: "project",
		name: "Cluster Host",
		body: "Submit jobs to slurm-gpu.",
	});
	writeFileSync(
		join(store.dir, saved.file),
		`${readFileSync(join(store.dir, saved.file), "utf8")}\nEdited.\n`,
	);
	const draft = {
		suggestedTitle: "Cluster Host",
		suggestedContent: "Use local CPU",
		suggestedType: "project" as const,
		suggestedLayer: "project" as const,
	};
	const layer1Hit = await routeAndApplyObservationDraft({
		draft,
		writableLayers: ["project", "global"],
		projectCwd: cwd,
		globalDir,
		sessionId: "sess-p01",
		policyMode: "auto_reversible",
	});
	expect(layer1Hit.outcome).toBe("confirm");
	if (layer1Hit.outcome !== "confirm") throw new Error("Expected Layer 1 confirm");
	expect(layer1Hit.conflict.existingFile).toBe(saved.file);
	const layer1Event = buildObservationConflictEvent({
		conflict: layer1Hit.conflict,
		projectCwd: cwd,
		sessionId: "sess-p01",
		traceId: "tr-l1",
		draft,
	});
	expect(layer1Event).toMatchObject({ v: 1, layer: "project", existingFile: saved.file });
});

it("P2-C adversarial: isolates throwing conflict subscriber and suppresses conflict event on non-conflicting strict_approval proposals", async () => {
	const root = await tempDir("pi-core-p2c-iso-");
	const cwd = join(root, "proj");
	const globalDir = join(root, "global");
	upsertCoreProfile(
		{ layer: "global", globalDir },
		{ category: "style", text: "所有图片导出为 SVG", locked: true },
	);
	const corePath = join(globalDir, CORE_PROFILE_FILE);
	const beforeCore = readFileSync(corePath, "utf8");
	const state: { policyMode: "auto_reversible" | "strict_approval"; draft: Record<string, string> } = {
		policyMode: "auto_reversible",
		draft: {
			title: "图片导出",
			body: "以后改输出 SVG 为 PNG。",
			basis: "user-stated",
			quote: "以后改输出 SVG 为 PNG",
			type: "feedback",
			layer: "project",
		},
	};
	const h = createIsolationHarness(cwd, globalDir, () => state);
	const activities: unknown[] = [];
	const seenConflicts: unknown[] = [];
	registerObservations(h.pi as never);
	h.pi.events.on(MEMORY_ACTIVITY_TOPIC, (ev) => activities.push(ev));
	h.pi.events.on(MEMORY_CONFLICT_TOPIC, (ev) => {
		seenConflicts.push(ev);
		throw new Error("boom from host subscriber");
	});

	await h.fireTurn("以后改输出 SVG 为 PNG。");
	expect(seenConflicts).toHaveLength(1);
	expect(seenConflicts[0]).toMatchObject({ v: 1, layer: "core_profile", existingLocked: true });
	expect(listPendingMemoryProposals(h.branch)).toHaveLength(1);
	expect(readFileSync(corePath, "utf8")).toBe(beforeCore);

	state.draft = {
		title: "代码格式化",
		body: "仓库统一使用 Biome 格式化代码。",
		basis: "user-stated",
		quote: "仓库统一使用 Biome 格式化代码",
		type: "project",
		layer: "project",
	};
	await h.fireTurn("仓库统一使用 Biome 格式化代码。");
	expect(activities).toHaveLength(1);
	expect(seenConflicts).toHaveLength(1);

	state.policyMode = "strict_approval";
	state.draft = {
		title: "文档目录",
		body: "实验记录归档到 docs/lab 目录。",
		basis: "user-stated",
		quote: "实验记录归档到 docs/lab 目录",
		type: "project",
		layer: "project",
	};
	await h.fireTurn("实验记录归档到 docs/lab 目录。");
	expect(listPendingMemoryProposals(h.branch)).toHaveLength(2);
	expect(seenConflicts).toHaveLength(1);
});
