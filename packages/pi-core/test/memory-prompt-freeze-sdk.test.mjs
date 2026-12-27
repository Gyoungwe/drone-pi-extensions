import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	collapseSystemMessages,
	createAssistantMessageEventStream,
	getSystemMessageText,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import piCore from "../dist/index.mjs";
import piCoreReadOnly from "../dist/index.readonly.mjs";
import { listMemories, MEMORY_CONTEXT_BRAND, MEMORY_CONTEXT_TOPIC, saveMemoryAsUser } from "../src/lib.ts";
import { serializeMemory } from "../src/memory/entries.ts";
import { DURABLE_MEMORY_MARKER } from "../src/memory/prompt.ts";
import { createMemoryPromptCache } from "../src/memory/prompt-freeze.ts";
import { openMemoryLayer } from "../src/memory/store.ts";
import { tempDir } from "./memory-helpers.mjs";

function makeFakeModel(supportsMidConvoSystemMessages) {
	return {
		id: supportsMidConvoSystemMessages ? "fake-claude" : "fake-qwen",
		name: supportsMidConvoSystemMessages ? "Fake Claude" : "Fake Qwen",
		api: "openai-completions",
		provider: "openai",
		baseUrl: "http://127.0.0.1:0",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
		compat: { supportsMidConvoSystemMessages },
	};
}

function makeFakeStreamFn(recordedCalls) {
	return (model, context) => {
		const systemMessages = context.messages.filter((m) => m.role === "system");
		const collapsed = collapseSystemMessages(context);
		const collapsedHead =
			collapsed.messages[0]?.role === "system" ? getSystemMessageText(collapsed.messages[0]) : "";
		recordedCalls.push({
			systemMessages: structuredClone(systemMessages),
			collapsedHead,
		});
		const stream = createAssistantMessageEventStream();
		const message = {
			role: "assistant",
			content: [{ type: "text", text: `ok-${recordedCalls.length}` }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 10,
				output: 5,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 15,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
		queueMicrotask(() => {
			stream.push({ type: "start", partial: message });
			stream.push({ type: "done", reason: "stop", message });
			stream.end();
		});
		return stream;
	};
}

async function createSdkHarness({
	supportsMidConvoSystemMessages,
	globalMemoryDir,
	trustRef,
	readOnlyOnly = false,
	extraExtensions = [],
}) {
	const project = await tempDir("pi-core-sdk-proj-");
	const agentDir = await tempDir("pi-core-sdk-agent-");
	const settings = SettingsManager.inMemory({ "pi-core": { globalMemoryDir } });
	settings.isProjectTrusted = () => trustRef.trusted;
	const model = makeFakeModel(supportsMidConvoSystemMessages);
	const recordedCalls = [];

	const loader = new DefaultResourceLoader({
		cwd: project,
		agentDir,
		settingsManager: settings,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		extensionFactories: [...(readOnlyOnly ? [piCoreReadOnly] : [piCore, piCoreReadOnly]), ...extraExtensions],
	});
	await loader.reload();

	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	await modelRuntime.setRuntimeApiKey("openai", "test-key");

	const { session } = await createAgentSession({
		cwd: project,
		agentDir,
		model,
		modelRuntime,
		resourceLoader: loader,
		settingsManager: settings,
		sessionManager: SessionManager.inMemory(),
	});
	session.agent.streamFunction = makeFakeStreamFn(recordedCalls);
	return { session, project, agentDir, recordedCalls };
}

function emitCompact(h, id) {
	return h.session.extensionRunner.emit({
		type: "session_compact",
		compactionEntry: {
			type: "compaction",
			id,
			parentId: null,
			timestamp: new Date().toISOString(),
			summary: "compacted",
			firstKeptEntryId: id,
			tokensBefore: 100,
		},
		fromExtension: false,
	});
}

async function verifyFreezeThenUserRefresh(h, globalDir, initial) {
	// Turn 1: initial injection
	await h.session.prompt("Turn 1");
	expect(h.recordedCalls).toHaveLength(1);
	expect(h.recordedCalls[0].systemMessages).toHaveLength(1);
	expect(h.recordedCalls[0].collapsedHead).toContain(DURABLE_MEMORY_MARKER);
	expect(h.recordedCalls[0].collapsedHead).toContain("Initial GRCh37");

	// Cross-session non-user write to global memory (another bot & plain Pi session)
	const globalStore = openMemoryLayer({ layer: "global", globalDir });
	globalStore.save("bot:other", { type: "reference", name: "Other bot note", body: "Cross-session A" });
	globalStore.save(null, { type: "project", name: "Other session note", body: "Cross-session B" });

	// Turn 2 & Turn 3: 0 new system patches, byte-identical collapsed head, no patch=null deletion
	await h.session.prompt("Turn 2");
	await h.session.prompt("Turn 3");
	expect(h.recordedCalls).toHaveLength(3);
	expect(h.recordedCalls[1].systemMessages).toHaveLength(1);
	expect(h.recordedCalls[2].systemMessages).toHaveLength(1);
	expect(h.recordedCalls[1].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);
	expect(h.recordedCalls[2].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);
	expect(h.recordedCalls[2].collapsedHead).toContain("Initial GRCh37");

	// Scenario B1: User edits existing entry -> strict Prefix freeze keeps Turn 4 & 5 byte-identical (zero cache bust!)
	saveMemoryAsUser(
		{ layer: "global", globalDir },
		{ type: "user", name: "Genome ref", body: "Corrected GRCh38", file: initial.file },
	);
	await h.session.prompt("Turn 4");
	expect(h.recordedCalls[3].systemMessages).toHaveLength(1);
	expect(h.recordedCalls[3].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);

	// Scenario B2: Direct file deletion of an injected entry -> stays frozen until explicit session_compact
	const filePath = join(listMemories({ layer: "global", globalDir }).dir, initial.file);
	rmSync(filePath);
	await h.session.prompt("Turn 5");
	expect(h.recordedCalls[4].systemMessages).toHaveLength(1);
	expect(h.recordedCalls[4].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);

	// Explicit session_compact resets the frozen snapshot and picks up latest disk state
	await emitCompact(h, "cmp-b2");
	await h.session.prompt("Turn 6");
	expect(h.recordedCalls[5].collapsedHead).not.toContain("Initial GRCh37");
	expect(h.recordedCalls[5].collapsedHead).not.toContain("Corrected GRCh38");
}

async function runCompactAndTrustRevocationScenario() {
	const globalDir = await tempDir("pi-core-sdk-global-c-");
	const trustRef = { trusted: true };
	const h = await createSdkHarness({
		supportsMidConvoSystemMessages: false,
		globalMemoryDir: globalDir,
		trustRef,
	});
	try {
		saveMemoryAsUser({ layer: "global", globalDir }, { type: "user", name: "Lab rule", body: "Use GRCh38" });
		await h.session.prompt("Turn 1 trusted");
		expect(h.recordedCalls[0].collapsedHead).toContain("Use GRCh38");

		openMemoryLayer({ layer: "global", globalDir }).save(null, {
			type: "project",
			name: "Fresh after compact",
			body: "Picked up after session_compact",
		});
		await h.session.prompt("Turn 2 still frozen");
		expect(h.recordedCalls[1].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);
		expect(h.recordedCalls[1].collapsedHead).not.toContain("Picked up after session_compact");

		await emitCompact(h, "cmp-1");
		await h.session.prompt("Turn 3 after compact");
		expect(h.recordedCalls[2].collapsedHead).toContain("Use GRCh38");
		expect(h.recordedCalls[2].collapsedHead).toContain("Picked up after session_compact");

		trustRef.trusted = false;
		await h.session.prompt("Turn 4 untrusted");
		expect(h.recordedCalls[3].collapsedHead).not.toContain("Use GRCh38");
		expect(h.recordedCalls[3].collapsedHead).not.toContain(DURABLE_MEMORY_MARKER);
	} finally {
		h.session.dispose();
	}
}

async function runEmptyTurnAndAccessRevocationScenario() {
	const globalDir = await tempDir("pi-core-sdk-global-empty-");
	const accessState = { project: "readwrite", global: "readwrite" };
	const h = await createSdkHarness({
		supportsMidConvoSystemMessages: false,
		globalMemoryDir: globalDir,
		trustRef: { trusted: true },
		extraExtensions: [
			(pi) => {
				pi.events.on(MEMORY_CONTEXT_TOPIC, (req) => {
					req.reply({
						[MEMORY_CONTEXT_BRAND]: true,
						v: 1,
						author: "bot:analyst",
						access: { ...accessState },
					});
				});
			},
		],
	});
	try {
		await h.session.prompt("Turn 1 empty");
		expect(h.recordedCalls[0].collapsedHead).not.toContain(DURABLE_MEMORY_MARKER);

		openMemoryLayer({ layer: "global", globalDir }).save("bot:other", {
			type: "project",
			name: "Other note",
			body: "Cross-session while empty",
		});
		await h.session.prompt("Turn 2 still empty");
		expect(h.recordedCalls[1].systemMessages).toHaveLength(1);
		expect(h.recordedCalls[1].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);

		saveMemoryAsUser(
			{ layer: "global", globalDir },
			{ type: "user", name: "First user rule", body: "Always report FDR" },
		);
		await h.session.prompt("Turn 3 still strictly frozen");
		expect(h.recordedCalls[2].systemMessages).toHaveLength(1);
		expect(h.recordedCalls[2].collapsedHead).toBe(h.recordedCalls[0].collapsedHead);

		await emitCompact(h, "cmp-d");
		await h.session.prompt("Turn 4 after compact");
		expect(h.recordedCalls[3].collapsedHead).toContain("Always report FDR");

		accessState.project = "off";
		accessState.global = "off";
		await h.session.prompt("Turn 5 access revoked");
		expect(h.recordedCalls[4].collapsedHead).not.toContain("Always report FDR");
		expect(h.recordedCalls[4].collapsedHead).not.toContain(DURABLE_MEMORY_MARKER);
	} finally {
		h.session.dispose();
	}
}

async function runLegacyMigrationRefreshScenario() {
	const globalDir = await tempDir("pi-core-sdk-global-legacy-");
	const h = await createSdkHarness({
		supportsMidConvoSystemMessages: false,
		globalMemoryDir: globalDir,
		trustRef: { trusted: true },
		readOnlyOnly: true,
	});
	try {
		const legacyDir = join(h.project, ".pi", "memory");
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(
			join(legacyDir, "user_legacy.md"),
			serializeMemory({ type: "user", name: "Legacy note", description: "Old", body: "From 0.x" }),
			"utf8",
		);

		await h.session.prompt("Turn 1 legacy");
		expect(h.recordedCalls[0].collapsedHead).toContain("From 0.x");

		saveMemoryAsUser(
			{ layer: "project", projectPath: h.project },
			{ type: "project", name: "Post migration", body: "New migrated rule" },
		);
		await h.session.prompt("Turn 2 post-migration");
		expect(h.recordedCalls[1].collapsedHead).toContain("New migrated rule");
	} finally {
		h.session.dispose();
	}
}

async function runCrossSessionIsolationScenario() {
	const isoProject = await tempDir("pi-core-iso-proj-");
	const isoGlobal = await tempDir("pi-core-iso-global-");
	saveMemoryAsUser({ layer: "global", globalDir: isoGlobal }, { type: "user", name: "Base", body: "V1" });
	const cache = createMemoryPromptCache();
	const firstA = cache.resolve({
		sessionId: "sess-a",
		cwd: isoProject,
		globalDir: isoGlobal,
		identity: null,
		trusted: true,
	});
	const firstB = cache.resolve({
		sessionId: "sess-b",
		cwd: isoProject,
		globalDir: isoGlobal,
		identity: null,
		trusted: true,
	});
	openMemoryLayer({ layer: "global", globalDir: isoGlobal }).save(null, {
		type: "project",
		name: "Cross",
		body: "V2 non-user",
	});
	cache.clear("sess-a");
	const afterA = cache.resolve({
		sessionId: "sess-a",
		cwd: isoProject,
		globalDir: isoGlobal,
		identity: null,
		trusted: true,
	});
	const afterB = cache.resolve({
		sessionId: "sess-b",
		cwd: isoProject,
		globalDir: isoGlobal,
		identity: null,
		trusted: true,
	});
	expect(afterA).toContain("V2 non-user");
	expect(afterA).not.toBe(firstA);
	expect(afterB).toBe(firstB);
	expect(afterB).not.toContain("V2 non-user");
}

describe("P0-5: Pi 1.10 real AgentSession SDK memory prompt freeze", () => {
	it.each([
		["supportsMidConvoSystemMessages=true (Anthropic-style)", true],
		["supportsMidConvoSystemMessages=false (Qwen/GLM-style)", false],
	])(
		"Scenario A & B (%s): freezes across cross-session non-user writes and refreshes once on user edit/delete",
		async (_label, supportsMidConvo) => {
			const globalDir = await tempDir("pi-core-sdk-global-");
			const h = await createSdkHarness({
				supportsMidConvoSystemMessages: supportsMidConvo,
				globalMemoryDir: globalDir,
				trustRef: { trusted: true },
			});
			try {
				const initial = saveMemoryAsUser(
					{ layer: "global", globalDir },
					{ type: "user", name: "Genome ref", body: "Initial GRCh37" },
				);
				await verifyFreezeThenUserRefresh(h, globalDir, initial);
			} finally {
				h.session.dispose();
			}
		},
	);

	it("Scenario C: clears snapshot on session_compact and trust revocation", async () => {
		await runCompactAndTrustRevocationScenario();
	});

	it("Scenario D: breaks ice from empty Turn 1 when user adds memory, and revokes on access=off", async () => {
		await runEmptyTurnAndAccessRevocationScenario();
	});

	it("Scenario E: refreshes when legacy .pi/memory migrates to .pi/pi-core/memory", async () => {
		await runLegacyMigrationRefreshScenario();
	});

	it("Scenario F: isolates sibling sessions when clearing one session snapshot", async () => {
		await runCrossSessionIsolationScenario();
	});
});
