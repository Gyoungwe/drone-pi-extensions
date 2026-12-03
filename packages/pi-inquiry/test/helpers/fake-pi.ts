import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { hostBus } from "./host-bus.js";

/** Minimal Pi host for the built entries: tool registry, lifecycle handlers, event bus and tool context. */
export interface FakeTool {
	name: string;
	annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
	exposure?: string;
	namespace?: { name: string };
	execute(
		id: string,
		params: unknown,
		signal: AbortSignal | undefined,
		update: undefined,
		ctx: unknown,
	): Promise<{
		details: Record<string, unknown>;
	}>;
}
type Factory = (pi: unknown, options?: { leaseDirectory?: string }) => Promise<void>;
const entry = (name: string) => new URL(`../../dist/${name}.mjs`, import.meta.url).href;

export async function workspace() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "pi-inquiry-entry-")));
	await mkdir(join(root, "project"));
	return {
		root,
		cwd: join(root, "project"),
		leases: join(root, "leases"),
		close: () => rm(root, { recursive: true, force: true }),
	};
}

export function context(cwd: string, overrides: Record<string, unknown> = {}) {
	return {
		cwd,
		hasUI: true,
		ui: { confirm: vi.fn(async () => true) },
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "session-1" },
		tools: [] as { name: string }[],
		executeTool: vi.fn(),
		...overrides,
	};
}

/** `session` is the ExtensionContext Pi hands to `session_start` handlers. */
export async function loadEntries(
	leases: string,
	settings: Record<string, unknown> = {},
	session: unknown = {},
) {
	const tools = new Map<string, FakeTool>(),
		handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>(),
		events = hostBus(),
		appendEntry = vi.fn();
	const pi = {
		registerTool: (tool: FakeTool) => {
			if (tools.has(tool.name)) throw new Error(`Tool "${tool.name}" registered twice`);
			tools.set(tool.name, tool);
		},
		on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			handlers.set(name, [...(handlers.get(name) ?? []), handler]),
		getSettings: () => settings,
		appendEntry,
		events,
	};
	const loaded: Record<string, string[]> = {};
	for (const name of ["index", "index.readonly"]) {
		const before = new Set(tools.keys());
		const factory = ((await import(entry(name))) as { default: Factory }).default;
		await factory(pi, { leaseDirectory: leases });
		loaded[name] = [...tools.keys()].filter((tool) => !before.has(tool));
	}
	const fire = async (name: string, ctx: unknown = session) => {
		for (const handler of handlers.get(name) ?? []) await handler({ type: name }, ctx);
	};
	await fire("session_start");
	const call = async (name: string, params: unknown, ctx: unknown) => {
		const tool = tools.get(name);
		if (!tool) throw new Error(`No tool ${name}`);
		return (await tool.execute("call", params, undefined, undefined, ctx)).details;
	};
	return { tools, loaded, events, appendEntry, call, fire };
}
