import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import type { PluginResourceInstance } from "@gyoungwe/plugin-api/resource";
import { afterEach, expect, it } from "vitest";
import { createKnowledgeConfigApi, type KnowledgeBinding } from "../src/core/config.js";
import { inspectNote, readNoteFile } from "../src/core/files.js";
import createIndexResource from "../src/desktop/index-resource.js";
import createDesktopRuntime from "../src/desktop/runtime.js";

// The host's refusal for a path it never granted (Drone file-capabilities resolveRoot).
const NOT_GRANTED = "Plugin root path was not granted";
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

interface Grant {
	vault: boolean;
	workspace: boolean | Error;
}
interface Paths {
	root: string;
	vault: string;
	workspace: string;
}
interface CallInput {
	path: string;
	root: string;
	operation: string;
	input: unknown;
	parameters: unknown;
}
interface Tool {
	name: string;
	execute(...args: unknown[]): Promise<{ details: { hits: Array<{ path: string }> } }>;
}

async function vaultOnDisk(): Promise<Paths & { binding: KnowledgeBinding }> {
	const root = await realpath(await mkdtemp(join(tmpdir(), "knowledge-project-root-")));
	const vault = join(root, "Vault");
	await mkdir(join(vault, "Library/Methods"), { recursive: true });
	await mkdir(join(vault, "Projects/alpha"), { recursive: true });
	await mkdir(join(root, "cache"));
	await writeFile(join(vault, "Library/Methods/orchid.md"), "# Orchid method\nOrchid controlled assay.\n");
	await writeFile(join(vault, "Projects/alpha/orchid-plan.md"), "# Orchid plan\nOrchid project plan.\n");
	const binding = await createKnowledgeConfigApi(undefined, join(root, "state")).saveKnowledgeBinding({
		vault,
		profile: "hybrid",
		depositMode: "verified",
		subagentPolicy: "none",
	});
	return { root, vault, workspace: join(root, "workspace"), binding };
}

async function vaultFile(vault: string, name: string, input: CallInput) {
	if (name === "files.list")
		return (await readdir(join(vault, input.path), { withFileTypes: true })).map((entry) => ({
			name: entry.name,
			kind: entry.isDirectory() ? "directory" : "file",
		}));
	const { stat } = await inspectNote(vault, input.path);
	if (name === "files.stat") return { kind: "file", version: stat };
	const note = await readNoteFile(vault, input.path);
	return { text: note.text, sha256: note.hash, bytes: note.bytes, version: stat };
}

/** In-process broker over a real Vault and index that grants only the listed roots. */
function broker(paths: Paths, binding: KnowledgeBinding, grant: Grant, signal: AbortSignal) {
	const workspaceReads: string[] = [];
	const resource: { index?: PluginResourceInstance } = {};
	const capabilities = {
		async call(name: string, raw: unknown): Promise<unknown> {
			const input = raw as CallInput;
			if (name === "state.readJson") return { kind: "value", value: binding };
			if (name === "session.inspect") return { agentActive: false, projectTrusted: true, readOnly: false };
			if (name === "roots.resolve") {
				if (input.path === paths.vault && grant.vault) return { handle: "vault-root" };
				if (input.path === paths.workspace && grant.workspace instanceof Error) throw grant.workspace;
				if (input.path === paths.workspace && grant.workspace) return { handle: "workspace-root" };
				throw new Error(NOT_GRANTED);
			}
			if (name.startsWith("files.") && input.root === "workspace-root") {
				workspaceReads.push(`${name}:${input.path}`);
				return { text: JSON.stringify({ knowledgeProjectId: "alpha" }) };
			}
			if (name.startsWith("files.")) return vaultFile(paths.vault, name, input);
			if (name === "resource.create") {
				resource.index = await createIndexResource({
					parameters: input.parameters,
					storageDirectory: join(paths.root, "cache"),
					signal,
					capabilities,
					events: { changed: () => undefined },
				});
				return { handle: "index-handle" };
			}
			if (name === "resource.invoke" && resource.index)
				return resource.index.invoke(input.operation, input.input);
			if (name === "resource.dispose") return null;
			throw new Error(`Capability not provided: ${name}`);
		},
	};
	return { capabilities, resource, workspaceReads };
}

async function fixture(grant: Grant) {
	const { binding, ...paths } = await vaultOnDisk();
	const controller = new AbortController();
	const { capabilities, resource, workspaceReads } = broker(paths, binding, grant, controller.signal);
	const runtime = await createDesktopRuntime({
		applicationId: "test",
		resourcesLifecycle: { dispose: async () => resource.index?.dispose() },
		resources: [{ kind: "state", handle: "state-root" }],
		signal: controller.signal,
		capabilities,
		events: { changed: () => undefined },
	});
	if (!runtime.createNativeSession) throw new Error("Knowledge runtime has no native session");
	const session = await runtime.createNativeSession();
	const tools = new Map<string, Tool>();
	const pi = { events: createEventBus(), on: () => undefined, registerCommand: () => undefined };
	await session.extension({ ...pi, registerTool: (tool: Tool) => tools.set(tool.name, tool) } as never);
	cleanups.push(async () => {
		await session.dispose();
		await runtime.dispose();
		await resource.index?.dispose();
		await rm(paths.root, { recursive: true, force: true });
	});
	const context = {
		cwd: paths.workspace,
		signal: controller.signal,
		sessionManager: { getSessionId: () => "s", getBranch: () => [] },
	};
	const run = (name: string, input: unknown) =>
		tools.get(name)?.execute(name, input, controller.signal, undefined, context);
	const search = async (query: string) =>
		(await run("knowledge_search", { query }))?.details.hits.map((hit) => hit.path);
	const operationSearch = (query: string) =>
		runtime.operations.search.execute(
			{ query, revision: binding.revision },
			{
				scope: { kind: "session", sessionId: "s", workspaceId: "w", workspaceDirectory: paths.workspace },
				signal: controller.signal,
				capabilities,
			},
		) as Promise<{ hits: Array<{ path: string }> }>;
	const prepare = () => run("research_prepare_knowledge", { query: "Orchid" });
	return { search, operationSearch, prepare, workspaceReads };
}

it("an ungranted project directory searches only the shared Vault instead of failing", async () => {
	const { search, operationSearch, prepare, workspaceReads } = await fixture({
		vault: true,
		workspace: false,
	});
	expect(await search("Orchid")).toEqual(["Library/Methods/orchid.md"]);
	expect((await operationSearch("Orchid")).hits.map((hit) => hit.path)).toEqual([
		"Library/Methods/orchid.md",
	]);
	// Project-scoped knowledge names the missing grant rather than the host's bare refusal.
	await expect(prepare()).rejects.toThrow("Project directory is not authorized for pi-knowledge");
	// No grant was requested and nothing in the project directory was read.
	expect(workspaceReads).toEqual([]);
});

it("a granted project directory keeps its project scope", async () => {
	const { search, workspaceReads } = await fixture({ vault: true, workspace: true });
	expect((await search("Orchid"))?.sort()).toEqual([
		"Library/Methods/orchid.md",
		"Projects/alpha/orchid-plan.md",
	]);
	expect(workspaceReads).toEqual(["files.readText:.pi/research-workspace.json"]);
});

it("an ungranted Vault and other project-root failures still fail", async () => {
	await expect((await fixture({ vault: false, workspace: false })).search("Orchid")).rejects.toThrow(
		NOT_GRANTED,
	);
	const io = Object.assign(new Error("Project root is unreadable"), { code: "EACCES" });
	await expect((await fixture({ vault: true, workspace: io })).search("Orchid")).rejects.toThrow(
		"Project root is unreadable",
	);
});
