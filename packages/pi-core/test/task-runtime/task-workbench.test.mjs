import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, vi } from "vitest";
import { createEvidenceRecovery } from "../../src/task-runtime/evidence.ts";
import { createTaskWorkbench, inspectTaskFile, LIMITS, WORKBENCH_ENTRY } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });
const dirs = [];
afterEach(async () => {
	for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function fixture() {
	const dir = await mkdtemp(join(tmpdir(), "drone-task-v2-"));
	dirs.push(dir);
	return dir;
}
function setup(extra = {}) {
	const entries = [];
	const j = createTaskWorkbench({
		persist: (data) => entries.push({ customType: WORKBENCH_ENTRY, data }),
		...extra,
	});
	j.attach("scope-a");
	j.begin("分析实验数据");
	// 任务只由 task_plan 开启；这些用例关心的是任务已存在之后的行为，所以直接开一个。
	j.openTask("分析实验数据", null);
	return { j, entries };
}
function act(j, action, extra = {}) {
	return j.command({ taskId: j.snapshot().id, revision: j.view().revision, action, ...extra });
}
const wikiVerifier = (resolve) => ({
	evidenceKind: "wiki-applied",
	operationVerifier: "wiki-review-record-not-scientific-proof",
	observe: (event, details) =>
		event.toolName === "research_propose_wiki_update" && details?.id ? { id: details.id } : null,
	resolve,
});
const effect = (id = "write-1", path = "data.csv") => ({
	toolName: "write",
	toolCallId: id,
	input: { path, content: "value\n1" },
});
const plan = (j, path = "data.csv") =>
	j.plan({ milestones: [{ id: "data", title: "交付数据文件", acceptance: { kind: "file", path } }] });
it("开新任务只切换当前任务，不会把上一个任务也一起继续下去", () => {
	const { j } = setup();
	const first = j.snapshot().id;
	// 新任务开出来后，它成为当前任务，上一个任务留在原地而不是被并行推进。
	const second = j.openTask("配置代码环境");
	expect(j.snapshot().id).toBe(second.id);
	expect(j.view().tasks.find((t) => t.id === first).state).not.toBe("running");
	// 后续回合一律沿用当前任务，不再因为措辞不同而另起一个。
	expect(j.begin("换个说法继续").taskId).toBe(second.id);
	expect(j.begin("那个路径改成 D 盘").taskId).toBe(second.id);
	expect(j.view().tasks).toHaveLength(2);
	// 用户显式选回上一个任务后，当前任务才切回去。
	j.command({ taskId: first, revision: j.view().revision, action: "select" });
	expect(j.begin("继续").taskId).toBe(first);
	expect(j.view().tasks).toHaveLength(2);
});
it("stale UI cannot select or acknowledge a different revision", () => {
	const { j } = setup();
	const old = j.view().revision;
	plan(j);
	expect(() => j.command({ taskId: j.snapshot().id, revision: old, action: "cancel" })).toThrow("Refresh");
});
it("other-session snapshots and fake state labels cannot grant completion", () => {
	const { j, entries } = setup();
	const restored = createTaskWorkbench();
	restored.attach("other", entries);
	expect(restored.snapshot()).toBeNull();
	expect(j.snapshot().state).not.toBe("completed");
});
it("pending side effects survive restart and cannot be blindly replayed", () => {
	const { j, entries } = setup();
	expect(j.guard(effect())).toBeNull();
	const restored = createTaskWorkbench();
	restored.attach("scope-a", entries);
	expect(restored.snapshot().state).toBe("blocked");
	restored.begin("继续");
	expect(restored.guard(effect("retry"))).toMatchObject({ block: true });
});
it("a task switch cannot steal an in-flight operation", () => {
	const { j } = setup();
	const first = j.snapshot().id;
	j.begin("second task");
	j.guard(effect());
	expect(() => j.command({ taskId: first, revision: j.view().revision, action: "select" })).toThrow(
		"Stop the running agent",
	);
});
it("three identical failures trip the guard while corrected arguments may proceed", async () => {
	const { j, entries } = setup();
	for (const id of ["one", "two", "three"]) {
		expect(j.guard(effect(id))).toBeNull();
		await j.observe({ ...effect(id), isError: true });
	}
	expect(j.snapshot().operations.filter((operation) => operation.state === "failed")).toHaveLength(3);
	expect(j.guard(effect("four"))).toMatchObject({
		block: true,
		reason: expect.stringContaining("failed three times"),
	});

	const legacyEntries = entries.map((entry) => {
		const data = structuredClone(entry.data);
		for (const task of data.tasks) delete task.failureCount;
		return { ...entry, data };
	});
	const restored = createTaskWorkbench();
	restored.attach("scope-a", legacyEntries);
	expect(restored.guard(effect("restored-four"))).toMatchObject({
		block: true,
		reason: expect.stringContaining("failed three times"),
	});
	expect(j.guard(effect("fixed", "fixed.csv"))).toBeNull();
});
it("status spam cannot reset stage or lifetime budgets", () => {
	const { j } = setup();
	for (let i = 0; i < LIMITS.stageCalls; i++)
		expect(j.guard({ toolName: "todo", toolCallId: String(i), input: {} })).toBeNull();
	expect(j.guard({ toolName: "todo", input: {} })).toMatchObject({ block: true });
	expect(j.snapshot().budget.calls).toBe(LIMITS.stageCalls);
	expect(j.guard({ toolName: "task_status" })).toBeNull();
});
it("explicit stage continuation never resets total budget", () => {
	const { j } = setup();
	for (let i = 0; i < 4; i++) {
		for (let k = 0; k < 48; k++) j.guard({ toolName: "read", toolCallId: `${i}-${k}`, input: {} });
		if (i < 3) act(j, "next-stage");
	}
	expect(() => act(j, "next-stage")).toThrow("Absolute task budget");
	expect(j.snapshot().budget.calls).toBe(192);
});
it.each(["completed", "verified", "operational"])(
	"model label %s does not satisfy acceptance",
	async (state) => {
		const { j } = setup();
		plan(j);
		j.guard({ toolName: "plugin", toolCallId: "p", input: {} });
		await j.observe({
			toolName: "plugin",
			toolCallId: "p",
			details: { state, verified: true, completed: true },
		});
		j.settle();
		expect(j.snapshot().state).not.toBe("completed");
	},
);
it("native file acceptance requires user-approved plan and real readback", async () => {
	const dir = await fixture();
	await writeFile(join(dir, "data.csv"), "value\n1");
	const { j } = setup();
	plan(j);
	await j.reconcile(dir);
	expect(j.snapshot().state).not.toBe("completed");
	act(j, "approve-plan");
	await j.reconcile(dir);
	expect(j.snapshot().state).toBe("completed");
	expect(j.render()).toContain("已完成");
});
it("keeps Vault-relative acceptance in the Vault root and preserves its identity", async () => {
	const observed = [];
	const j = createTaskWorkbench({
		requireAuthorization: true,
		inspect: async (_cwd, path, expected) => {
			observed.push({ path, expected });
			return {
				path,
				absolutePath: `/vault/${path}`,
				rootKind: expected.rootKind,
				sha256: "a".repeat(64),
			};
		},
	});
	j.attach("scope-vault");
	j.begin("核对论文笔记");
	j.openTask("核对论文笔记", null);
	j.plan({
		milestones: [
			{
				id: "paper",
				title: "论文笔记",
				acceptance: { kind: "file", path: "Library/Papers/paper.md", rootKind: "vault" },
			},
		],
	});
	act(j, "approve-plan");
	await j.reconcile("/workspace");
	expect(observed[0]).toMatchObject({ path: "Library/Papers/paper.md", expected: { rootKind: "vault" } });
	expect(j.snapshot().milestones[0].state).toBe("completed");
});
it("observed milestone progress can checkpoint once, not by re-writing status", async () => {
	const dir = await fixture();
	const { j } = setup();
	plan(j);
	act(j, "approve-plan");
	j.guard(effect());
	await writeFile(join(dir, "data.csv"), "value\n1");
	await j.observe(effect(), dir);
	expect(j.advanceStage()).toBe(true);
	expect(j.advanceStage()).toBe(false);
	expect(j.snapshot().budget.calls).toBe(1);
});
it("dependencies reject missing IDs and cycles before any plan is saved", () => {
	const { j } = setup();
	expect(() =>
		j.plan({
			milestones: [{ id: "a", title: "A", dependsOn: ["b"], acceptance: { kind: "file", path: "a" } }],
		}),
	).toThrow("Dependencies");
	expect(j.snapshot().milestones).toEqual([]);
});
it("unresolved Wiki candidate is never completed by a model flag", async () => {
	// wiki_review 验收器由知识扩展登记（挂钩 2）：这里注入同形定义，只识别候选、不读回结果
	const { j } = setup({ verifiers: { wiki_review: wikiVerifier(async () => null) } });
	j.guard({ toolName: "research_propose_wiki_update", toolCallId: "wiki", input: {} });
	await j.observe({
		toolName: "research_propose_wiki_update",
		toolCallId: "wiki",
		details: { id: "candidate-1", status: "applied" },
	});
	j.settle();
	expect(j.snapshot().operations[0].state).toBe("awaiting-review");
	expect(j.snapshot().operations[0].review).toEqual({ kind: "wiki_review", id: "candidate-1", path: null });
	expect(j.snapshot().state).not.toBe("completed");
});
it("only scoped Wiki review records satisfy a Wiki milestone", async () => {
	const { j } = setup({
		verifiers: {
			wiki_review: wikiVerifier(async () => ({ status: "applied", path: "Wiki/Topic.md", stale: false })),
		},
	});
	j.plan({
		milestones: [
			{ id: "wiki", title: "审核并应用", acceptance: { kind: "wiki_review", path: "Wiki/Topic.md" } },
		],
	});
	act(j, "approve-plan");
	j.guard({ toolName: "research_propose_wiki_update", toolCallId: "wiki", input: {} });
	await j.observe({
		toolName: "research_propose_wiki_update",
		toolCallId: "wiki",
		details: { id: "candidate-1" },
	});
	await j.reconcile("/unused");
	expect(j.snapshot().state).toBe("completed");
	expect(j.snapshot().milestones[0].evidence).toMatchObject({
		kind: "wiki-applied",
		candidateId: "candidate-1",
	});
	expect(j.snapshot().operations[0].verifier).toBe("wiki-review-record-not-scientific-proof");
});
it("unregistered acceptance kinds are rejected at plan time and plugin kinds verify read-only", async () => {
	const j = createTaskWorkbench({
		requireAuthorization: true,
		verifiers: {
			zotero_item: {
				fields: ["doi"],
				evidenceKind: "zotero-read-only-item-identity",
				verify: async (acceptance) =>
					acceptance.doi === "10.1/ok" ? { state: "found", itemId: "ABCD1234" } : { state: "not-found" },
				consent: (acceptance) => (acceptance.doi ? { doi: acceptance.doi } : null),
			},
		},
	});
	j.attach("scope-acceptance");
	j.begin("把两篇文献收进 Zotero");
	expect(() =>
		j.plan({ milestones: [{ id: "x", title: "X", acceptance: { kind: "mystery", path: "a" } }] }),
	).toThrow("Acceptance must be one of file | human_review | zotero_item");
	j.plan({
		milestones: [
			{ id: "ok", title: "入库", acceptance: { kind: "zotero_item", doi: "10.1/ok", collection: "dropped" } },
			{ id: "miss", title: "缺失", acceptance: { kind: "zotero_item", doi: "10.1/missing" } },
		],
	});
	// 未声明的字段不会进入契约
	expect(j.snapshot().milestones[0].acceptance).toEqual({
		kind: "zotero_item",
		path: "",
		sha256: null,
		doi: "10.1/ok",
	});
	act(j, "authorize-task");
	expect(j.authorization(true).acceptances).toEqual([
		{ milestoneId: "ok", kind: "zotero_item", doi: "10.1/ok" },
		{ milestoneId: "miss", kind: "zotero_item", doi: "10.1/missing" },
	]);
	await j.reconcile("/unused");
	const [ok, miss] = j.snapshot().milestones;
	expect(ok).toMatchObject({
		state: "completed",
		evidence: { kind: "zotero-read-only-item-identity", itemId: "ABCD1234" },
	});
	expect(miss).toMatchObject({ state: "blocked", evidence: { state: "not-found" } });
});
it("waiting time is separate and cancellation is not consent", () => {
	let clock = 0;
	const { j } = setup({ now: () => new Date(clock).toISOString() });
	const a = j.wait({ kind: "authorization", title: "选择写入方式", reason: "需要用户选择" });
	clock = 120000;
	expect(j.view().tasks[0].waitMs).toBe(120000);
	act(j, "dismiss", { actionId: a.id });
	expect(j.snapshot().state).toBe("blocked");
	expect(j.snapshot().actions[0].state).toBe("cancelled");
});
it("archiving requires an explicitly closed task with nothing pending and frees history capacity", () => {
	const { j, entries } = setup();
	const first = j.snapshot().id;
	// Running task with a pending user action cannot be archived; archiving is not consent or confirmation.
	const a = j.wait({ kind: "authorization", title: "选择写入方式", reason: "需要用户选择" });
	expect(() => act(j, "archive")).toThrow("Cancel or finish");
	act(j, "dismiss", { actionId: a.id });
	expect(j.snapshot().state).toBe("blocked");
	// Unknown effects must be reconciled first.
	j.guard(effect("w-unknown"));
	j.pause("user-aborted");
	expect(j.snapshot().operations[0].state).toBe("unknown");
	expect(() => act(j, "archive")).toThrow("Reconcile unknown effects");
	act(j, "confirm-outcome", { operationId: j.snapshot().operations[0].id });
	act(j, "archive");
	const archived = j.view().tasks.find((t) => t.id === first);
	expect(archived.state).toBe("archived");
	expect(archived.archivedFrom).toBe("partial");
	expect(j.view().activeTaskId).toBeNull();
	// Archived tasks are never resumed by a continuation and do not count toward the selection prompt.
	j.openTask("新的任务");
	expect(j.begin("继续").taskId).not.toBe(first);
	expect(() => j.command({ taskId: first, revision: j.view().revision, action: "archive" })).toThrow(
		"Cancel or finish",
	);
	// Capacity: with the book full, only the oldest archived task is dropped; open tasks are never discarded.
	for (let i = j.view().tasks.length; i < LIMITS.tasks; i++) j.openTask(`任务 ${i}`);
	expect(j.view().tasks).toHaveLength(LIMITS.tasks);
	j.openTask("再来一个");
	expect(j.view().tasks).toHaveLength(LIMITS.tasks);
	expect(j.view().tasks.some((t) => t.id === first)).toBe(false);
	expect(() => j.openTask("超出容量")).toThrow("Archive a finished task");
	// Durable: the archived state survives restart from the persisted ledger.
	const restored = createTaskWorkbench();
	restored.attach("scope-a", entries);
	expect(restored.view().tasks).toHaveLength(LIMITS.tasks);
	expect(restored.view().tasks.some((t) => t.id === first)).toBe(false);
});
it("action links reject credentials and executable protocols", () => {
	const { j } = setup();
	for (const url of [
		"javascript:alert(1)",
		"https://x.invalid/?token=secret",
		"https://user:password@x.invalid/",
	])
		expect(() => j.wait({ kind: "download", title: "Paper", url })).toThrow();
});
it("file selection is explicit; duplicates are not counted twice", async () => {
	const dir = await fixture();
	await writeFile(join(dir, "a.csv"), "value\n1");
	const { j } = setup();
	const a = j.wait({ kind: "file", title: "A" }),
		b = j.wait({ kind: "file", title: "B" });
	const input = (id) => ({
		taskId: j.snapshot().id,
		revision: j.view().revision,
		actionId: id,
		path: "a.csv",
	});
	await j.acceptFile(input(a.id), dir);
	await expect(j.acceptFile(input(b.id), dir)).rejects.toThrow("already associated");
});
it("HTML disguised as a PDF is rejected without mutation", async () => {
	const dir = await fixture();
	await writeFile(join(dir, "paper.pdf"), "<html>sign in</html>");
	await expect(inspectTaskFile(dir, "paper.pdf", { kind: "pdf" })).rejects.toThrow("Not a PDF");
});
it("private files, stale versions and changed binding do not inherit verification", async () => {
	const dir = await fixture();
	await writeFile(join(dir, ".env"), "KEY=secret");
	await expect(inspectTaskFile(dir, ".env")).rejects.toThrow("non-private");
	const { j } = setup();
	const result = j.begin("继续", [], "new-binding");
	expect(result.blocked).toBe(true);
	expect(j.guard(effect())).toMatchObject({ block: true });
});
it("legacy checkpoints migrate as unreviewed without changing original records", () => {
	const entries = [
		{
			customType: "drone-task-checkpoint-v1",
			data: { scope: "a", goal: "old task", receipts: [{ id: "old", tool: "bash", state: "verified" }] },
		},
	];
	const j = createTaskWorkbench();
	j.attach("a", entries);
	expect(j.snapshot().receipts[0].state).toBe("legacy-unreviewed");
	expect(entries[0].data.receipts[0].state).toBe("verified");
});
it("evicted evidence is restored under current permission/version and remains bounded", async () => {
	const dir = await fixture();
	await writeFile(join(dir, "data.txt"), "one\ntwo\nthree");
	const allow = vi.fn(async () => {}),
		e = createEvidenceRecovery({
			authorize: allow,
			files: { inspect: inspectTaskFile, readText: (path) => readFile(path, "utf8") },
		});
	e.attach("s", "t");
	await e.capture({ toolCallId: "r", input: { path: "data.txt", offset: 2, limit: 1 } }, dir, null);
	await expect(e.restore({ receiptId: "r", path: "data.txt" }, dir, async () => null)).rejects.toThrow(
		"recovery-unavailable",
	);
	for (let i = 0; i < 2; i++) {
		e.evict(["r"]);
		expect((await e.restore({ receiptId: "r", path: "data.txt" }, dir, async () => null)).text).toBe("two");
	}
	e.evict(["r"]);
	await expect(e.restore({ receiptId: "r", path: "data.txt" }, dir, async () => null)).rejects.toThrow(
		"recovery-unavailable",
	);
	expect(allow).toHaveBeenCalledTimes(2);
});
it("revoked permission or changed bytes invalidate recovery instead of reusing a cache grant", async () => {
	const dir = await fixture();
	await writeFile(join(dir, "data.txt"), "one");
	const allow = vi.fn(async () => {}),
		e = createEvidenceRecovery({
			authorize: allow,
			files: { inspect: inspectTaskFile, readText: (path) => readFile(path, "utf8") },
		});
	e.attach("s", "t");
	await e.capture({ toolCallId: "r", input: { path: "data.txt" } }, dir, "binding");
	e.evict(["r"]);
	allow.mockRejectedValueOnce(new Error("denied"));
	await expect(e.restore({ receiptId: "r", path: "data.txt" }, dir, async () => "binding")).rejects.toThrow(
		"denied",
	);
	await writeFile(join(dir, "data.txt"), "two");
	await expect(e.restore({ receiptId: "r", path: "data.txt" }, dir, async () => "binding")).rejects.toThrow(
		"differs",
	);
});
it("host delivery keeps an encoded artifact link even after trailing shell receipts", async () => {
	const cwd = await fixture(),
		path = "报告 (1)#100%.md";
	const { j } = setup();
	const e = effect("file", path);
	j.guard(e);
	await writeFile(join(cwd, path), "value\n1");
	await j.observe({ ...e, isError: false }, cwd);
	for (let i = 0; i < 4; i++) {
		const shell = { toolName: "bash", toolCallId: `read-${i}`, input: { command: `echo ${i}` } };
		j.guard(shell);
		await j.observe({ ...shell, isError: false }, cwd);
	}
	const text = j.render();
	expect(text).toContain("[报告 (1)#100%.md](");
	expect(text).toContain("%20%281%29%23100%25.md");
});
it("host delivery does not link unexecuted crash-time write intents", () => {
	const { j } = setup();
	j.guard(effect());
	j.pause("user-stop");
	expect(j.render()).not.toContain("](./data.csv)");
});
it("matches a host-observed absolute artifact to its agreed relative milestone immediately", async () => {
	const cwd = await fixture(),
		path = join(cwd, "data.csv");
	await writeFile(path, "value\n1");
	const { j } = setup({
		inspect: async () => ({ path: path.replaceAll("\\", "/"), bytes: 7, sha256: "a".repeat(64) }),
	});
	plan(j);
	const event = effect("absolute", path);
	expect(j.guard(event)).toBeNull();
	await j.observe(event, cwd);
	expect(j.snapshot().milestones[0].state).toBe("completed");
});
it("does not match same-named files from a different directory", async () => {
	const cwd = await fixture(),
		other = await fixture();
	const { j } = setup({
		inspect: async () => ({
			path: join(other, "data.csv").replaceAll("\\", "/"),
			bytes: 7,
			sha256: "a".repeat(64),
		}),
	});
	plan(j);
	const event = effect("wrong", join(other, "data.csv"));
	j.guard(event);
	await j.observe(event, cwd);
	expect(j.snapshot().milestones[0].state).not.toBe("completed");
});
