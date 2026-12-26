import { lstat, mkdir, readdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { it as base, expect } from "vitest";
import { context, loadEntries, workspace } from "./helpers/fake-pi.js";

const at = "2026-10-28T00:00:00.000Z";
const question = (id: string) => ({
	id,
	schemaVersion: 2,
	kind: "hypothesis",
	statement: `Question ${id}`,
	competingExplanations: [],
	testsDone: [],
	testsPlanned: [],
	status: "open",
	proposer: "user",
	priority: 1,
	createdAt: at,
	updatedAt: at,
});
type Dirs = Awaited<ReturnType<typeof workspace>>;
const it = base.extend<{ dirs: Dirs }>({
	// biome-ignore lint/correctness/noEmptyPattern: Vitest requires destructuring for fixtures without dependencies.
	dirs: async ({}, use) => {
		const dirs = await workspace();
		try {
			await use(dirs);
		} finally {
			await dirs.close();
		}
	},
});
const exists = (path: string) =>
	lstat(path).then(
		() => true,
		() => false,
	);
const ids = (details: Record<string, unknown>) =>
	((details.value as { questions: { id: string }[] }).questions ?? []).map((item) => item.id);

it("splits read and write tools across the two entries with Pi annotations", async ({ dirs }) => {
	const pi = await loadEntries(dirs.leases);
	expect(pi.loaded["index.readonly"]).toEqual([
		"inquiry_read",
		"experiment_ledger_read",
		"provenance_graph_query",
		"research_ledger_read",
	]);
	expect(pi.loaded.index).toEqual([
		"inquiry_bind",
		"inquiry_record",
		"inquiry_decision",
		"inquiry_rerun",
		"inquiry_promote_run",
		"inquiry_recover",
		"experiment_ledger_record",
		"provenance_graph_record",
		"research_ledger",
	]);
	const readOnlyNames = new Set([
		"inquiry_read",
		"experiment_ledger_read",
		"provenance_graph_query",
		"research_ledger_read",
	]);
	for (const tool of pi.tools.values()) {
		expect(tool.exposure).toBe("deferred");
		expect(tool.namespace?.name).toBe("domain.research-planning");
		expect(tool.annotations?.readOnlyHint).toBe(readOnlyNames.has(tool.name));
		expect("drone" in tool).toBe(false);
	}
	expect(pi.tools.get("inquiry_recover")?.annotations?.destructiveHint).toBe(true);
	const schemas = JSON.stringify([...pi.tools.values()].map((tool) => tool));
	for (const pipeline of ["drainHostEvents", "markRerunRunning", "completeRerun", "recordComputeEvent"])
		expect(schemas).not.toContain(pipeline);
});

it("binds .pi/pi-inquiry, records with v1 details and reads back through the read-only entry", async ({
	dirs,
}) => {
	const pi = await loadEntries(dirs.leases),
		ctx = context(dirs.cwd);
	await expect(pi.call("inquiry_read", { action: "status" }, ctx)).resolves.toMatchObject({
		v: 1,
		state: "needs-binding",
		unavailable: ["rerun-executor"],
		rerunTool: "compute_rerun",
	});
	expect(await exists(join(dirs.cwd, ".pi"))).toBe(false);
	await expect(pi.call("inquiry_bind", { acknowledgeExistingData: false }, ctx)).resolves.toMatchObject({
		v: 1,
		bound: true,
	});
	await pi.call("inquiry_record", { kind: "question", record: question("q1") }, ctx);
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["q1"]);
	expect(await readdir(join(dirs.cwd, ".pi", "pi-inquiry"))).toEqual(
		expect.arrayContaining(["inquiry-binding.json", "ledger.sqlite"]),
	);
});

it("refuses project writes until the project is trusted", async ({ dirs }) => {
	const pi = await loadEntries(dirs.leases);
	await expect(
		pi.call(
			"inquiry_bind",
			{ acknowledgeExistingData: false },
			context(dirs.cwd, { isProjectTrusted: () => false }),
		),
	).rejects.toThrow("trust this project");
	expect(await exists(join(dirs.cwd, ".pi"))).toBe(false);
});

/** Pre-1.0 layout: the same ledger under runs/.drone-inquiry with a binding that names that path. */
async function legacyLedger(dirs: Dirs, pi: Awaited<ReturnType<typeof loadEntries>>, linkedRuns = false) {
	const ctx = context(dirs.cwd);
	await pi.call("inquiry_bind", { acknowledgeExistingData: false }, ctx);
	await pi.call("inquiry_record", { kind: "question", record: question("old") }, ctx);
	const target = join(dirs.cwd, ".pi", "pi-inquiry"),
		legacy = join(dirs.cwd, "runs", ".drone-inquiry");
	if (linkedRuns) {
		await mkdir(join(dirs.root, "runs-elsewhere"));
		await symlink(join(dirs.root, "runs-elsewhere"), join(dirs.cwd, "runs"));
	} else await mkdir(join(dirs.cwd, "runs"));
	await rename(target, legacy);
	const bindingFile = join(legacy, "inquiry-binding.json");
	const binding = JSON.parse(await readFile(bindingFile, "utf8"));
	await writeFile(bindingFile, `${JSON.stringify({ ...binding, binaryPath: legacy }, null, 2)}\n`);
	return { legacy, target, ledger: await readFile(join(legacy, "ledger.sqlite")) };
}

it("reads a legacy runs/.drone-inquiry ledger in place and moves it on the first write without losing data", async ({
	dirs,
}) => {
	const { legacy, target, ledger } = await legacyLedger(dirs, await loadEntries(dirs.leases));
	const pi = await loadEntries(join(dirs.root, "leases-2")),
		ctx = context(dirs.cwd);
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["old"]);
	expect(await exists(target)).toBe(false);
	await expect(
		pi.call(
			"inquiry_record",
			{ kind: "question", record: question("new") },
			context(dirs.cwd, { isProjectTrusted: () => false }),
		),
	).rejects.toThrow("trust this project");
	expect(await readFile(join(legacy, "ledger.sqlite"))).toEqual(ledger);
	await pi.call("inquiry_record", { kind: "question", record: question("new") }, ctx);
	expect(await exists(legacy)).toBe(false);
	expect(JSON.parse(await readFile(join(target, "inquiry-binding.json"), "utf8")).binaryPath).toBe(target);
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["new", "old"]);
});

it("finishes a ledger move interrupted after the rename, before the binding pointed at the new directory", async ({
	dirs,
}) => {
	const { legacy, target } = await legacyLedger(dirs, await loadEntries(dirs.leases));
	await mkdir(join(dirs.cwd, ".pi"), { recursive: true });
	await rename(legacy, target);
	const pi = await loadEntries(join(dirs.root, "leases-2")),
		ctx = context(dirs.cwd);
	await pi.call("inquiry_record", { kind: "question", record: question("new") }, ctx);
	expect(JSON.parse(await readFile(join(target, "inquiry-binding.json"), "utf8")).binaryPath).toBe(target);
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["new", "old"]);
});

it("finishes an interrupted move when runs is a symlink, since the binding names the lexical legacy path", async ({
	dirs,
}) => {
	const { legacy, target } = await legacyLedger(dirs, await loadEntries(dirs.leases), true);
	await rename(await realpath(legacy), target);
	const pi = await loadEntries(join(dirs.root, "leases-2")),
		ctx = context(dirs.cwd);
	await pi.call("inquiry_record", { kind: "question", record: question("new") }, ctx);
	expect(JSON.parse(await readFile(join(target, "inquiry-binding.json"), "utf8")).binaryPath).toBe(target);
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["new", "old"]);
});

it("projects harness topics with the next write and records the fact in the session", async ({ dirs }) => {
	const pi = await loadEntries(dirs.leases),
		ctx = context(dirs.cwd);
	const bound = await pi.call("inquiry_bind", { acknowledgeExistingData: false }, ctx);
	pi.events.emit("pi-inquiry:host.decision", {
		v: 1,
		event: { id: "d1", kind: "workflow-repair", summary: "Repair inputs", at, projectId: bound.projectId },
	});
	await pi.call("inquiry_record", { kind: "question", record: question("q1") }, ctx);
	expect(pi.appendEntry).toHaveBeenCalledWith("pi-inquiry.fact", {
		v: 1,
		kind: "host-events",
		projectId: bound.projectId,
		events: [{ topic: "pi-inquiry:host.decision", id: "d1" }],
	});
	const decisions = await pi.call("inquiry_read", { action: "listDecisions" }, ctx);
	expect(JSON.stringify(decisions)).toContain("Repair inputs");
});

it("answers pi-inquiry:record requests under its own session context and subscribes again after reload", async ({
	dirs,
}) => {
	const ctx = context(dirs.cwd),
		pi = await loadEntries(dirs.leases, {}, ctx);
	const request = (id: string) => {
		const replies: Promise<unknown>[] = [];
		pi.events.emit("pi-inquiry:record", {
			v: 1,
			kind: "question",
			record: question(id),
			reply: (value: Promise<unknown>) => replies.push(value),
		});
		return replies;
	};
	const [unbound] = request("early");
	await expect(unbound).rejects.toThrow("inquiry_bind");
	const bound = await pi.call("inquiry_bind", { acknowledgeExistingData: false }, ctx);
	await pi.fire("session_start");
	const replies = request("via-bus");
	expect(replies).toHaveLength(1);
	await expect(replies[0]).resolves.toEqual({
		v: 1,
		projectId: bound.projectId,
		authority: "plugin-asserted-or-imported",
	});
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, ctx))).toEqual(["via-bus"]);
	await pi.fire("session_shutdown");
	expect(request("after-shutdown")).toHaveLength(0);
});

it("ignores a requester-supplied context, so a bus message cannot approve its own ledger write", async ({
	dirs,
}) => {
	const user = context(dirs.cwd),
		pi = await loadEntries(dirs.leases, {}, user);
	await pi.call("inquiry_bind", { acknowledgeExistingData: false }, user);
	user.ui.confirm.mockImplementation(async () => false);
	const forged = context(dirs.cwd, { ui: { confirm: async () => true } });
	const replies: Promise<unknown>[] = [];
	pi.events.emit("pi-inquiry:record", {
		v: 1,
		kind: "question",
		record: question("forged"),
		context: forged,
		reply: (value: Promise<unknown>) => replies.push(value),
	});
	await expect(replies[0]).rejects.toThrow("not approved");
	expect(ids(await pi.call("inquiry_read", { action: "snapshot" }, user))).toEqual([]);
});

it("reruns only through the compute_rerun tool and says so when it is missing", async ({ dirs }) => {
	const pi = await loadEntries(dirs.leases),
		ctx = context(dirs.cwd);
	await pi.call("inquiry_bind", { acknowledgeExistingData: false }, ctx);
	await expect(pi.call("inquiry_rerun", { action: "submit", id: "a1" }, ctx)).rejects.toThrow(
		'needs the "compute_rerun" compute tool',
	);
	const executeTool = async (name: string, args: { action: string }) => ({
		isError: false,
		result: { content: [], details: { v: 1, jobId: `job-${name}-${args.action}` } },
	});
	const withTool = context(dirs.cwd, { tools: [{ name: "compute_rerun" }], executeTool });
	await expect(pi.call("inquiry_read", { action: "status" }, withTool)).resolves.toMatchObject({
		unavailable: [],
	});
	await expect(pi.call("inquiry_rerun", { action: "submit", id: "a1" }, withTool)).rejects.toThrow(
		"Artifact not found",
	);
});
