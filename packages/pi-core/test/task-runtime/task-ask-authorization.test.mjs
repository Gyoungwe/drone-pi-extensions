import { expect, vi } from "vitest";
import { createTaskAuthorization } from "../../src/task-runtime/ask-authorization.ts";
import { createTaskWorkbench, WORKBENCH_ENTRY } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

function fixture(compute) {
	const journal = createTaskWorkbench({ requireAuthorization: true });
	journal.attach("session-a");
	journal.begin("Create a bounded report");
	journal.plan({
		summary: "Create report only",
		writeRoots: [],
		...(compute ? { compute } : {}),
		milestones: [
			{ id: "report", title: "Report", dependsOn: [], acceptance: { kind: "file", path: "report.md" } },
		],
	});
	const input = () => ({
		taskId: journal.snapshot().id,
		revision: journal.view().revision,
		action: "authorize-task",
	});
	return { journal, input, ask: createTaskAuthorization(journal) };
}

function persistedFixture(binding = null) {
	const entries = [];
	const journal = createTaskWorkbench({
		requireAuthorization: true,
		persist: (data) => entries.push({ customType: WORKBENCH_ENTRY, data }),
	});
	journal.attach("session-a");
	journal.begin("Create a bounded report", [], binding);
	journal.plan({
		summary: "Create report only",
		writeRoots: [],
		milestones: [
			{ id: "report", title: "Report", dependsOn: [], acceptance: { kind: "file", path: "report.md" } },
		],
	});
	const input = () => ({
		taskId: journal.snapshot().id,
		revision: journal.view().revision,
		action: "authorize-task",
	});
	return { journal, entries, input, ask: createTaskAuthorization(journal) };
}

it("shows the approved compute host and budget in the ask_user contract", async () => {
	const f = fixture({
		hosts: ["slurm-a"],
		remoteRead: ["/data/in"],
		remoteWrite: ["/data/out"],
		workflows: ["rnaseq"],
		budget: { maxCoreHours: 10, maxWalltimeMinutes: 60, maxConcurrentJobs: 2, maxDiskGb: 20 },
	});
	const confirmed = vi.fn(async () => false);
	await f.ask(f.input(), { ui: { confirm: confirmed } });
	expect(confirmed).toHaveBeenCalledWith(
		expect.any(String),
		expect.stringContaining("slurm-a"),
		expect.any(Object),
	);
	expect(confirmed.mock.calls[0][1]).toContain("60");
});
it("rejects a task revision changed while the form is open", async () => {
	const f = fixture();
	await expect(
		f.ask(f.input(), {
			ui: {
				confirm: async () => {
					f.journal.command({ ...f.input(), action: "cancel" });
					return true;
				},
			},
		}),
	).rejects.toThrow("changed");
	expect(f.journal.authorization()).toBeFalsy();
});
it("does not approve a changed binding or a cancelled signal", async () => {
	const f = fixture();
	let binding = "one";
	const ask = createTaskAuthorization(f.journal, async () => binding);
	await expect(
		ask(f.input(), {
			ui: {
				confirm: async () => {
					binding = "two";
					return true;
				},
			},
		}),
	).rejects.toThrow("binding changed");
	const controller = new AbortController();
	expect(
		await f.ask(
			f.input(),
			{
				ui: {
					confirm: async () => {
						controller.abort();
						return true;
					},
				},
			},
			controller.signal,
		),
	).toBe(false);
	expect(f.journal.authorization()).toBeFalsy();
});
it("authorization handoffs use ask_user and do not mint directory permissions", async () => {
	const f = fixture();
	const action = f.journal.wait({
		kind: "authorization",
		title: "Confirm task scope",
		reason: "Needs a user decision",
	});
	const input = { ...f.input(), action: "ask-authorization", actionId: action.id };
	expect(await f.ask(input, { ui: { confirm: async () => true } })).toBe(true);
	expect(f.journal.snapshot().actions[0].state).toBe("acknowledged");
	expect(f.journal.authorization()).toBeFalsy();
});
it("deduplicates simultaneous requests for the same revision", async () => {
	const f = fixture();
	let resolve;
	const confirm = vi.fn(
		() =>
			new Promise((r) => {
				resolve = r;
			}),
	);
	const input = f.input(),
		ctx = { ui: { confirm } };
	const a = f.ask(input, ctx),
		b = f.ask(input, ctx);
	await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce());
	resolve(true);
	expect(await a).toBe(true);
	expect(await b).toBe(true);
});

it("does not reopen the task authorization dialog after consent exists", async () => {
	const f = fixture();
	const confirm = vi.fn(async () => true);
	const ctx = { ui: { confirm } };
	expect(await f.ask(f.input(), ctx)).toBe(true);
	expect(confirm).toHaveBeenCalledOnce();
	// A replayed authorize-task command is idempotent and must not look like a
	// second authorization request to the user.
	expect(await f.ask(f.input(), ctx)).toBe(true);
	expect(confirm).toHaveBeenCalledOnce();
});

it("reopens authorization when the persisted contract no longer matches consent", async () => {
	const original = persistedFixture();
	const confirm = vi.fn(async () => true);
	expect(await original.ask(original.input(), { ui: { confirm } })).toBe(true);

	const replay = structuredClone(original.entries);
	replay.at(-1).data.tasks[0].authorizationSummary = "A different scope";
	const changed = createTaskWorkbench({ requireAuthorization: true });
	changed.attach("session-a", replay);
	const changedAsk = createTaskAuthorization(changed);
	const changedInput = {
		taskId: changed.snapshot().id,
		revision: changed.view().revision,
		action: "authorize-task",
	};
	const replayConfirm = vi.fn(async () => false);
	expect(await changedAsk(changedInput, { ui: { confirm: replayConfirm } })).toBe(false);
	expect(replayConfirm).toHaveBeenCalledOnce();
});

it("reopens authorization when the live knowledge binding changed", async () => {
	let binding = "vault-a";
	const f = persistedFixture(binding);
	const confirm = vi.fn(async () => true);
	const ask = createTaskAuthorization(f.journal, async () => binding);
	expect(await ask(f.input(), { ui: { confirm } })).toBe(true);

	binding = "vault-b";
	const replayConfirm = vi.fn(async () => false);
	expect(await ask(f.input(), { ui: { confirm: replayConfirm } })).toBe(false);
	expect(replayConfirm).toHaveBeenCalledOnce();
});
