import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKnowledgeRuntime } from "../src/core/knowledge-runtime.js";
import { createKnowledgePublication } from "../src/core/publication.js";
import { createKnowledgeRuntimeHost } from "../src/core/runtime-host.js";
import { createKnowledgeUi } from "../src/core/ui-state.js";
import { acquireKnowledgeWriterLease } from "../src/core/writer-lease.js";
import { createKnowledgeInterface } from "../src/extension/internal-knowledge-extension.js";
import { createNativeSession } from "../src/extension/knowledge-extension.js";
import { isKnowledgeRequest, promoteKnowledgeTurn } from "../src/extension/knowledge-interface-turn.js";
import { attachedWriter, settingsConfig } from "./helpers/settings-config.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const step of cleanups.splice(0).reverse()) await step();
});

type HookHandler = (...args: unknown[]) => unknown;

interface PublishedMessage {
	knowledgePublication?: { status?: string };
	content: unknown;
}

async function invokeMessageEnd(
	hooks: Map<string, HookHandler>,
	event: unknown,
	ctx: unknown,
): Promise<{ message: PublishedMessage }> {
	const handler = hooks.get("message_end");
	expect(handler).toBeTypeOf("function");
	if (!handler) throw new Error("missing message_end hook");
	return (await handler(event, ctx)) as { message: PublishedMessage };
}

function createPublicationHarness(config: ReturnType<typeof settingsConfig>, mode: "automatic" | "strict") {
	const ui = createKnowledgeUi(createKnowledgeRuntimeHost(), config);
	const api = createKnowledgePublication(
		ui,
		{ readReviewMode: async () => mode },
		config,
		new AbortController().signal,
	);
	const hooks = new Map<string, HookHandler>();
	const control = api.registerAnswerPublication(
		{ on: (name: string, hook: HookHandler) => hooks.set(name, hook) },
		{ getCurrent: () => null },
	);
	cleanups.push(async () => ui.dispose());
	return { hooks, control };
}

async function createBoundVaultRuntime(root: string) {
	const vault = join(root, "Vault");
	const agentDir = join(root, "agent");
	await mkdir(join(vault, "Wiki"), { recursive: true });
	await mkdir(agentDir);
	await writeFile(join(vault, "Home.md"), "# Home\n[[Wiki/Index]]\n");
	await writeFile(join(vault, "Wiki/Index.md"), "# Wiki\n");
	const config = settingsConfig(join(root, "state"));
	await config.saveKnowledgeBinding({
		vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "none",
	});
	const host = createKnowledgeRuntimeHost();
	host.configureKnowledgeWorker(
		(_url, options) => new Worker(new URL("../lib/knowledge/runtime/worker.mjs", import.meta.url), options),
	);
	const owner = createKnowledgeRuntime(config, host, attachedWriter(config), {}, (input) =>
		acquireKnowledgeWriterLease(input, join(root, "leases"), root),
	);
	cleanups.push(() => owner.dispose());
	const modelRuntime = await ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: null,
		allowModelNetwork: false,
		refreshOnCreate: false,
	});
	const provider = fauxProvider({ provider: "ssh-chat-test", tokensPerSecond: 0 });
	modelRuntime.registerNativeProvider(provider.provider);
	await modelRuntime.setRuntimeApiKey("ssh-chat-test", "offline-test-only");
	return { agentDir, native: createNativeSession(owner), modelRuntime, provider };
}

function createInterfaceHarness(config: ReturnType<typeof settingsConfig>) {
	const host = createKnowledgeRuntimeHost();
	const owner = createKnowledgeRuntime(config, host, attachedWriter(config));
	cleanups.push(() => owner.dispose());
	const publication = createKnowledgePublication(
		owner.ui,
		owner.reviewPolicy,
		owner.config,
		new AbortController().signal,
	);
	const hooks = new Map<string, HookHandler>();
	const pi = {
		on: (name: string, handler: HookHandler) => hooks.set(name, handler),
		registerTool: () => undefined,
		registerCommand: () => undefined,
		appendEntry: () => undefined,
		sendMessage: () => undefined,
		events: { on: () => () => undefined, emit: () => undefined },
	};
	const session = createKnowledgeInterface({
		host: owner.host,
		config: owner.config,
		services: owner.services,
		publication,
		delivery: owner.delivery,
		specialists: owner.specialistTools,
		topics: owner.topics,
		ui: owner.ui,
		wiki: owner.wiki,
	}).registerKnowledgeInterface(pi);
	cleanups.push(() => session.dispose());
	return { hooks, session };
}

describe("T790b unconfigured and disabled Vault gate", () => {
	it("releases assistant replies as unconfigured when no Vault is configured even if !started", async () => {
		const config = settingsConfig("/tmp/knowledge-unconfigured-gate");
		const { hooks } = createPublicationHarness(config, "strict");
		const original = fauxAssistantMessage("SSH keys are stored in ~/.ssh.", { stopReason: "stop" });
		const { message } = await invokeMessageEnd(
			hooks,
			{ message: original },
			{ cwd: "/tmp", sessionId: "unconfigured-1" },
		);
		expect(message.knowledgePublication).toMatchObject({ status: "unconfigured" });
		expect(message.content).toEqual([{ type: "text", text: "SSH keys are stored in ~/.ssh." }]);
	});

	it("releases assistant replies as unconfigured when pi-knowledge.enabled is false even with dir set", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "knowledge-disabled-gate-")));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const vault = join(root, "Vault");
		await mkdir(vault);
		const config = settingsConfig(join(root, "state"));
		config.own.dir = vault;
		config.own.enabled = false;
		const { hooks } = createPublicationHarness(config, "strict");
		const original = fauxAssistantMessage("Disabled vault reply.", { stopReason: "stop" });
		const { message } = await invokeMessageEnd(
			hooks,
			{ message: original },
			{ cwd: root, sessionId: "disabled-1" },
		);
		expect(message.knowledgePublication).toMatchObject({ status: "unconfigured" });
		expect(message.content).toEqual([{ type: "text", text: "Disabled vault reply." }]);
	});

	it("does not block an unprimed custom-message continuation turn with or without a Vault", async () => {
		const root = await realpath(await mkdtemp(join(tmpdir(), "knowledge-custom-turn-")));
		cleanups.push(() => rm(root, { recursive: true, force: true }));
		const vault = join(root, "Vault");
		await mkdir(vault);

		for (const withVault of [false, true]) {
			const config = settingsConfig(join(root, withVault ? "state-vault" : "state-none"));
			if (withVault) config.own.dir = vault;
			const { hooks, session } = createInterfaceHarness(config);
			const ctx = {
				cwd: root,
				sessionId: `custom-${withVault}`,
				sessionManager: { getSessionId: () => `custom-${withVault}`, getBranch: () => [] },
				ui: { select: async () => undefined },
			};
			await expect(
				session.beforeStart({ messageType: "custom" }, ctx as Record<string, unknown>),
			).resolves.toEqual({});
			const original = fauxAssistantMessage("Custom continuation finished.", { stopReason: "stop" });
			const { message } = await invokeMessageEnd(hooks, { message: original }, ctx);
			expect(message.knowledgePublication).toMatchObject({ status: "unconfigured" });
			expect(message.content).toEqual([{ type: "text", text: "Custom continuation finished." }]);
		}
	});
});

describe("T790b ordinary chat routing and promotion guard", () => {
	it("does not promote publication to required when calling promoteKnowledgeTurn without a binding", () => {
		const begin = vi.fn();
		const beginKnowledgeFlow = vi.fn();
		const session = {
			turnKnowledgeRequested: false,
			turnBinding: null,
			publication: { begin },
			api: {
				knowledgeAvailable: () => true,
				beginKnowledgeFlow,
			},
		};
		promoteKnowledgeTurn(session as never, { cwd: "/tmp" } as never);
		expect(session.turnKnowledgeRequested).toBe(false);
		expect(begin).not.toHaveBeenCalled();
		expect(beginKnowledgeFlow).not.toHaveBeenCalled();
	});

	it("tightens KNOWLEDGE_REQUEST so everyday SSH/software questions do not trigger Vault prep", () => {
		const session = {
			api: { deliveryContract: () => null },
		};
		for (const ordinary of [
			"怎么用 ssh 检查密钥",
			"这个软件如何使用",
			"有什么方法可以修复这个 bug",
			"how do I use git rebase",
			"which software or method works best here",
		]) {
			expect(isKnowledgeRequest(session as never, ordinary)).toBe(false);
		}
		for (const explicit of [
			"查一下知识库里的记录",
			"这篇论文的证据和引文在哪里",
			"check the vault wiki citations",
			"search obsidian papers for this evidence note",
		]) {
			expect(isKnowledgeRequest(session as never, explicit)).toBe(true);
		}
	});
});

async function runBoundVaultPrompt(prefix: string, prompt: string, reply: string) {
	const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const { agentDir, native, modelRuntime, provider } = await createBoundVaultRuntime(root);
	const observed: unknown[] = [];
	const sdk = await createAgentSessionRuntime(
		async ({ cwd, agentDir: dir, sessionManager }) => {
			const services = await createAgentSessionServices({
				cwd,
				agentDir: dir,
				modelRuntime,
				settingsManager: SettingsManager.inMemory(),
				resourceLoaderOptions: {
					noExtensions: true,
					noSkills: true,
					noContextFiles: true,
					extensionFactories: [
						native.extension,
						(pi) => {
							pi.on("message_end", (event) => {
								if (event.message.role !== "assistant") return;
								const published = event.message as { knowledgePublication?: unknown };
								observed.push(published.knowledgePublication);
							});
						},
					],
				},
			});
			const result = await createAgentSessionFromServices({
				services,
				sessionManager,
				model: provider.getModel(),
				tools: [],
			});
			return { ...result, services, diagnostics: services.diagnostics };
		},
		{ cwd: root, agentDir, sessionManager: SessionManager.create(root, join(root, "history")) },
	);
	cleanups.push(() => sdk.dispose());
	await sdk.session.bindExtensions({
		onError: (error) => {
			throw error;
		},
	});
	provider.setResponses([fauxAssistantMessage(reply)]);
	await sdk.session.prompt(prompt);
	const final = sdk.session.messages.findLast((m) => m.role === "assistant");
	const text =
		final && Array.isArray(final.content)
			? final.content.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("")
			: "";
	return { text, observed };
}

async function runPublicationErrorCase(mode: "automatic" | "strict", code: string, reply: string) {
	const root = await realpath(await mkdtemp(join(tmpdir(), `knowledge-gate-${code}-`)));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const vault = join(root, "Vault");
	await mkdir(vault, { recursive: true });
	const config = settingsConfig(join(root, "state"));
	await config.saveKnowledgeBinding({
		vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "none",
	});
	const ui = createKnowledgeUi(createKnowledgeRuntimeHost(), config);
	cleanups.push(async () => ui.dispose());
	const api = createKnowledgePublication(
		ui,
		{ readReviewMode: async () => mode },
		config,
		new AbortController().signal,
	);
	const hooks = new Map<string, HookHandler>();
	const current =
		code === "not-prepared"
			? null
			: {
					ticket: "t1",
					query: "check citations",
					service: {
						check: async () => ({}),
						validateAnswer: async () => {
							throw Object.assign(new Error(code), { code, verified: { unverifiedCitationCount: 1 } });
						},
					},
				};
	const control = api.registerAnswerPublication(
		{ on: (name: string, hook: HookHandler) => hooks.set(name, hook) },
		{ getCurrent: () => current },
	);
	control.begin(true, true);
	const res = await invokeMessageEnd(
		hooks,
		{ message: fauxAssistantMessage(reply, { stopReason: "stop" }) },
		{ cwd: root, sessionId: "s-cit" },
	);
	const blocks = Array.isArray(res.message.content) ? res.message.content : [];
	const text = blocks.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).join("");
	return { text, pub: res.message.knowledgePublication };
}

describe("T790b bound Vault ordinary SSH chat integration", () => {
	it("does not trigger false not-prepared advisories on SSH chat even when a Vault is bound", async () => {
		const { text, observed } = await runBoundVaultPrompt(
			"knowledge-ssh-chat-",
			"怎么用 ssh 检查当前密钥？",
			"Run ssh-add -l to list loaded keys.",
		);
		expect(text).toBe("Run ssh-add -l to list loaded keys.");
		expect(text).not.toContain("知识库准备步骤");
		expect(observed).toEqual([expect.objectContaining({ status: "unconfigured" })]);
	});

	it("silently omits the not-prepared advisory suffix when a turn ends without preparing the Vault", async () => {
		const { text } = await runBoundVaultPrompt(
			"knowledge-not-prepared-silent-",
			"请帮我基于知识库里的方法总结一下这段文献",
			"这是一段直接给出的文献解读。",
		);
		expect(text).toBe("这是一段直接给出的文献解读。");
		expect(text).not.toContain("【有提醒】");
		expect(text).not.toContain("知识库准备步骤未完成");
	});

	it("still warns when an unsearched turn fabricates a wikilink citation", async () => {
		const { text, observed } = await runBoundVaultPrompt(
			"knowledge-not-prepared-fake-cite-",
			"请帮我基于知识库里的方法总结一下这段文献",
			"根据 [[Papers/fabricated-2026]]，实验结论显著成立。",
		);
		expect(text).toContain("【有提醒】");
		expect(observed).toEqual([
			expect.objectContaining({
				status: "released",
				scientificallyVerified: false,
				unverifiedCitationCount: 1,
				unverifiedCitations: ["Papers/fabricated-2026.md"],
				warnings: [expect.objectContaining({ code: "search-required" })],
			}),
		]);
	});

	it("keeps fabricated/tampered citation advisories and strict blocks active for not-prepared, search-required, source-changed, citation-invalid, and source-unread", async () => {
		for (const code of ["not-prepared", "search-required"]) {
			expect((await runPublicationErrorCase("automatic", code, "无引用的直接回答。")).text).not.toContain(
				"【有提醒】",
			);
			expect((await runPublicationErrorCase("automatic", code, "见 [[Papers/fake-note]]。")).text).toContain(
				"【有提醒】",
			);
		}

		for (const code of ["source-changed", "citation-invalid", "source-unread"]) {
			const auto = await runPublicationErrorCase("automatic", code, "见 [[Papers/fake-note]]。");
			expect(auto.text).toContain("【有提醒】");
			expect(auto.pub).toMatchObject({ status: "released", scientificallyVerified: false });

			const strict = await runPublicationErrorCase("strict", code, "见 [[Papers/fake-note]]。");
			expect(strict.text).toContain("【知识库检查未通过】");
			expect(strict.pub).toMatchObject({ status: "blocked", reason: code });
		}
	});
});
