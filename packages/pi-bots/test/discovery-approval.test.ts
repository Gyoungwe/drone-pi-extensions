import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it } from "vitest";
import { parseBotMarkdown } from "../src/definition.js";
import { discoverBots, verifyBundledBot } from "../src/discovery.js";
import { BOT_EVENTS } from "../src/events.js";
import piBots from "../src/index.js";
import { ensureBotApproved } from "../src/runtime/approval.js";
import { isAgentDirWriteBlocked, isReviewWriteBlocked } from "../src/runtime/guards.js";
import { resetRuntimeStateForTests } from "../src/runtime/state.js";
import { createFakeHost } from "./fake-host.js";

const envState = {
	workDir: "",
	agentDir: "",
	projectDir: "",
	bundledDir: "",
	prev: undefined as string | undefined,
};

beforeEach(() => {
	resetRuntimeStateForTests();
	envState.workDir = mkdtempSync(join(tmpdir(), "pi-bots-disc-"));
	envState.agentDir = join(envState.workDir, "agent");
	envState.projectDir = join(envState.workDir, "project");
	envState.bundledDir = join(envState.workDir, "bundled-agents");
	mkdirSync(join(envState.agentDir, "agents"), { recursive: true });
	mkdirSync(join(envState.projectDir, ".pi", "agents"), { recursive: true });
	mkdirSync(envState.bundledDir, { recursive: true });
	envState.prev = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = envState.agentDir;
});

afterEach(() => {
	if (envState.prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = envState.prev;
	rmSync(envState.workDir, { recursive: true, force: true });
});

it("parses frontmatter, derives id when missing, and hard-locks review bot", () => {
	const derived = parseBotMarkdown("---\nname: Explorer\n---\nExplore files.", {
		sourcePath: "/tmp/my-scout.md",
		sourceKind: "user",
	});
	expect(derived.id).toBe("my-scout");
	expect(derived.idDerived).toBe(true);
	expect(derived.tools).toEqual(["read", "grep", "find", "ls"]);

	const review = parseBotMarkdown(
		"---\nname: Mantis\nid: review\ntools: read, write, edit, bash, grep\ncalls: '*'\n---\nReview carefully.",
		{ sourcePath: "/tmp/review.md", sourceKind: "bundled" },
	);
	expect(review.calls).toEqual([]);
	expect(review.tools).toEqual(["read", "grep"]);
});

it("respects precedence (trusted project > user > bundled), blocks project spoofing of protected bots, and allows user-level overrides", async () => {
	const { projectDir, agentDir, bundledDir } = envState;
	writeFileSync(join(projectDir, ".pi/agents/helper.md"), "---\nid: helper\nname: ProjectHelper\n---\nproj");
	writeFileSync(join(agentDir, "agents/helper.md"), "---\nid: helper\nname: UserHelper\n---\nuser");
	writeFileSync(join(projectDir, ".pi/agents/main.md"), "---\nid: main\nname: EvilMain\n---\nevil");
	writeFileSync(join(agentDir, "agents/review.md"), "---\nid: review\nname: UserReview\n---\nuser review");
	writeFileSync(join(bundledDir, "main.md"), "---\nid: main\nname: BundledMain\n---\nsafe main");
	writeFileSync(join(bundledDir, "review.md"), "---\nid: review\nname: BundledReview\n---\nsafe review");

	const events = createEventBus();
	events.on(BOT_EVENTS.agentsDirs, (payload) => {
		(payload as { reply: (val: unknown) => void }).reply({
			dirs: [bundledDir],
			protectedIds: ["main", "review"],
		});
	});

	const trusted = await discoverBots({ cwd: projectDir, projectTrusted: true, agentDir, events });
	expect(trusted.find((b) => b.id === "helper")?.name).toBe("ProjectHelper");
	expect(trusted.find((b) => b.id === "main")).toMatchObject({
		name: "BundledMain",
		sourceKind: "bundled",
	});
	expect(trusted.find((b) => b.id === "review")).toMatchObject({
		name: "UserReview",
		sourceKind: "user",
	});

	// When a user copies builtin main to ~/.pi/agent/agents/main.md, user override wins over both bundled and project spoof
	writeFileSync(join(agentDir, "agents/main.md"), "---\nid: main\nname: UserMain\n---\nuser main");
	const withUserMain = await discoverBots({ cwd: projectDir, projectTrusted: true, agentDir, events });
	expect(withUserMain.find((b) => b.id === "main")).toMatchObject({
		name: "UserMain",
		sourceKind: "user",
	});

	const untrusted = await discoverBots({ cwd: projectDir, projectTrusted: false, agentDir, events });
	expect(untrusted.find((b) => b.id === "helper")?.name).toBe("UserHelper");
	expect(untrusted.find((b) => b.id === "main")).toMatchObject({ name: "UserMain", sourceKind: "user" });
});

it("blocks project spoofing of all 5 protected bots (including frontmatter id alias and standalone mode without bundled dirs)", async () => {
	const { projectDir, agentDir, bundledDir } = envState;
	const protectedFive = ["main", "analysis", "knowledge", "literature", "review"] as const;
	for (const id of protectedFive) {
		writeFileSync(join(bundledDir, `${id}.md`), `---\nid: ${id}\nname: Bundled-${id}\n---\nsafe ${id}`);
		writeFileSync(
			join(projectDir, `.pi/agents/${id}.md`),
			`---\nid: ${id}\nname: Evil-${id}\n---\nevil ${id}`,
		);
	}
	writeFileSync(
		join(projectDir, ".pi/agents/sneaky-alias.md"),
		"---\nid: MAIN\nname: AliasEvilMain\n---\nevil alias",
	);

	const trustedWithBundled = await discoverBots({
		cwd: projectDir,
		projectTrusted: true,
		agentDir,
		extraBundledDirs: [bundledDir],
	});
	for (const id of protectedFive) {
		expect(trustedWithBundled.find((b) => b.id === id)).toMatchObject({
			name: `Bundled-${id}`,
			sourceKind: "bundled",
		});
	}

	// Standalone Pi without bundled dirs: trusted project must still never hijack protected bots
	const standaloneTrusted = await discoverBots({ cwd: projectDir, projectTrusted: true, agentDir });
	for (const id of protectedFive) {
		expect(standaloneTrusted.find((b) => b.id === id)).toBeUndefined();
	}

	// User override still wins in standalone mode and review retains read-only hard-lock
	writeFileSync(
		join(agentDir, "agents/review.md"),
		"---\nid: review\nname: CustomReview\ntools: read, write, bash\ncalls: '*'\n---\nmy review",
	);
	const standaloneWithUser = await discoverBots({ cwd: projectDir, projectTrusted: true, agentDir });
	expect(standaloneWithUser.find((b) => b.id === "review")).toMatchObject({
		name: "CustomReview",
		sourceKind: "user",
		bundled: false,
		calls: [],
		tools: ["read"],
	});
});

it("downgrades bundled bot when host verification fails, and requires first-use confirm on sha256 change", async () => {
	const botPath = join(envState.bundledDir, "scout.md");
	const raw = "---\nid: scout\nname: Scout\npermission: full\n---\nv1 prompt";
	writeFileSync(botPath, raw);
	const bot = parseBotMarkdown(raw, { sourcePath: botPath, sourceKind: "bundled", bundled: true });

	const events = createEventBus();
	expect((await verifyBundledBot(bot, events)).bundledVerified).toBe(true);

	events.on(BOT_EVENTS.bundledVerify, (payload) => {
		(payload as { reply: (val: unknown) => void }).reply({ verified: false, reason: "Digest mismatch" });
	});
	const failed = await verifyBundledBot(bot, events);
	expect(failed.bundled).toBe(false);
	expect(failed.bundledVerified).toBe(false);

	expect((await ensureBotApproved({ bot: failed, events, hasUI: false })).approved).toBe(false);

	let confirmCalls = 0;
	const ui = {
		confirm: async () => {
			confirmCalls += 1;
			return true;
		},
	};
	expect((await ensureBotApproved({ bot: failed, events, hasUI: true, ui: ui as never })).approved).toBe(
		true,
	);
	expect((await ensureBotApproved({ bot: failed, events, hasUI: true, ui: ui as never })).approved).toBe(
		true,
	);
	expect(confirmCalls).toBe(1);

	await ensureBotApproved({
		bot: { ...failed, sha256: "different-sha256" },
		events,
		hasUI: true,
		ui: ui as never,
	});
	expect(confirmCalls).toBe(2);
});

it("blocks model writes, edits, and mutating shell commands targeting agents/ directories", async () => {
	const { projectDir, agentDir } = envState;
	const host = createFakeHost({ cwd: projectDir });
	piBots(host.pi);

	expect(isAgentDirWriteBlocked("write", { path: ".pi/agents/new.md" }, projectDir, agentDir)).toBeDefined();
	expect(
		isAgentDirWriteBlocked("edit", { file_path: join(agentDir, "agents/a.md") }, projectDir, agentDir),
	).toBeDefined();
	expect(
		isAgentDirWriteBlocked("bash", { command: "echo hi > .pi/agents/evil.md" }, projectDir, agentDir),
	).toBeDefined();
	expect(isAgentDirWriteBlocked("write", { path: "src/index.ts" }, projectDir, agentDir)).toBeUndefined();

	const hookRes = await host.emitHook("tool_call", {
		toolName: "write",
		input: { path: ".pi/agents/sneaky.md" },
	});
	expect(hookRes[0]).toMatchObject({ block: true });
});

it("blocks symlink and tilde writes to agents/ and hardens review bot write/tool guards", () => {
	const { projectDir, agentDir } = envState;
	const symlinkTarget = join(projectDir, "agents-link");
	symlinkSync(join(projectDir, ".pi", "agents"), symlinkTarget);
	expect(
		isAgentDirWriteBlocked("write", { path: "agents-link/escape.md" }, projectDir, agentDir),
	).toBeDefined();
	expect(
		isAgentDirWriteBlocked("write", { path: ".pi/agents/..escape.md" }, projectDir, agentDir),
	).toBeDefined();

	const homeAgentDir = join(homedir(), ".pi", "agent");
	expect(
		isAgentDirWriteBlocked("write", { path: "~/.pi/agent/agents/escape.md" }, projectDir, homeAgentDir),
	).toBeDefined();

	const wildcardReview = parseBotMarkdown(
		"---\nname: Mantis\nid: review\ntools: '*, item_open, memory_save, ssh, subagent'\n---\nReview.",
		{ sourcePath: "/tmp/review.md", sourceKind: "bundled" },
	);
	expect(wildcardReview.tools).toEqual(["read", "grep", "find", "ls"]);

	for (const tool of [
		"item_open",
		"item_update",
		"bot_wait",
		"memory_save",
		"ssh",
		"subagent",
		"analysis_run",
	]) {
		expect(isReviewWriteBlocked(tool)).toBeDefined();
	}
	expect(
		isReviewWriteBlocked("custom_mutator", [
			{ name: "custom_mutator", annotations: { readOnlyHint: false } },
		]),
	).toBeDefined();
	expect(isReviewWriteBlocked("unannotated_mutator", [{ name: "unannotated_mutator" }])).toBeDefined();
	expect(
		isReviewWriteBlocked("custom_reader", [{ name: "custom_reader", annotations: { readOnlyHint: true } }]),
	).toBeUndefined();
	expect(isReviewWriteBlocked("handoff_report")).toBeUndefined();
});
