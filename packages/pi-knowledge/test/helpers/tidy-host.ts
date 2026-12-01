import { createHash } from "node:crypto";
import type { PluginRuntimeCapabilities } from "@gyoungwe/plugin-api/runtime";
import type { KnowledgeBinding } from "../../src/core/config.js";
import type { KnowledgeIndexFiles } from "../../src/core/index-runtime-ports.js";
import { runTidyPlan } from "../../src/core/kb-tidy-plan.js";
import { createKnowledgeTidy } from "../../src/desktop/tidy-service.js";

/**
 * A fake host for the tidy runtime that behaves like the broker: `files.writeText` enforces
 * `expectedHash`, `files.moveBatch` / `files.undoMoveBatch` exist only when asked for and really
 * move the in-memory files, and plugin state is versioned JSON. No real Vault.
 */
export const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
export const NOW = Date.now();
export const OLD = NOW - 60 * 60 * 1000;
const BINDING: KnowledgeBinding = {
	version: 1,
	vault: "/vault",
	vaultId: "a".repeat(24),
	revision: 3,
	profile: "hybrid",
	depositMode: "rich",
	subagentPolicy: "read-local",
	updatedAt: "2026-12-01T00:00:00.000Z",
};

export interface FakeHost {
	files: Map<string, { bytes: Buffer; mtimeMs: number }>;
	calls: Array<{ name: string; input: Record<string, unknown> }>;
	/** Runs after a successful text write, like a sync tool touching the file right away. */
	afterWrite?: (path: string) => void;
	capabilities: PluginRuntimeCapabilities;
}

function fail(message: string, code?: string): never {
	throw Object.assign(new Error(message), code ? { code } : {});
}

/** The union of the capability inputs the fake host reads. */
interface HostInput {
	path: string;
	value?: unknown;
	expectedVersion?: string | null;
	text?: string;
	expectedHash?: string | null;
	moves?: Array<{ from: string; to: string }>;
}

/** `files.moveBatch` and `files.undoMoveBatch` over the in-memory files; undo reverses the last batch. */
function moveHandlers(files: FakeHost["files"]): Record<string, (input: HostInput) => unknown> {
	const moved: Array<{ from: string; to: string }> = [];
	const move = (from: string, to: string) => {
		for (const [path, file] of [...files]) {
			if (path !== from && !path.startsWith(`${from}/`)) continue;
			files.delete(path);
			files.set(to + path.slice(from.length), file);
		}
	};
	return {
		"files.moveBatch": (input) => {
			if (!Array.isArray(input.moves)) fail("Invalid plugin capability input: files.moveBatch");
			const items = input.moves.map(({ from, to }: { from: string; to: string }) => {
				move(from, to);
				moved.push({ from, to });
				return { from, to, status: "moved" };
			});
			return { batchId: "host-batch-1", completed: true, items };
		},
		"files.undoMoveBatch": () => {
			const items = moved.reverse().map(({ from, to }) => {
				move(to, from);
				return { from, to, status: "undone" };
			});
			moved.length = 0;
			return { batchId: "host-batch-1", completed: true, items };
		},
	};
}

export function fakeHost(
	vault: Record<string, string | Buffer>,
	options: { moveBatch?: boolean } = {},
): FakeHost {
	const files = new Map(
		Object.entries(vault).map(([path, text]) => [path, { bytes: Buffer.from(text), mtimeMs: OLD }]),
	);
	const state = new Map<string, unknown>();
	const host: FakeHost = { files, calls: [], capabilities: { call: async () => undefined } };
	const version = (value: unknown) => sha(JSON.stringify(value));
	const handlers: Record<string, (input: HostInput) => unknown> = {
		"roots.resolve": () => ({ handle: "vault-root" }),
		"state.readJson": ({ path }) =>
			state.has(path)
				? { kind: "value", value: state.get(path), version: version(state.get(path)) }
				: { kind: "missing" },
		"state.list": ({ path }) =>
			[...state.keys()]
				.filter((key) => key.startsWith(`${path}/`))
				.map((key) => ({ name: key.slice(path.length + 1), kind: "file" })),
		"state.ensureDirectory": () => ({ created: false }),
		"state.writeJson": ({ path, value, expectedVersion }) => {
			if ((state.has(path) ? version(state.get(path)) : null) !== expectedVersion)
				fail("state version conflict");
			state.set(path, structuredClone(value));
			return { kind: "value", value, version: version(value) };
		},
		"files.readBinary": ({ path }) => {
			const file = files.get(path) ?? fail("missing", "ENOENT");
			return {
				base64: file.bytes.toString("base64"),
				sha256: sha(file.bytes),
				bytes: file.bytes.length,
				version: { mtimeMs: file.mtimeMs },
			};
		},
		"files.writeText": ({ path, text = fail("text is required"), expectedHash }) => {
			const current = files.get(path);
			if ((current ? sha(current.bytes) : null) !== expectedHash)
				fail("Plugin file version conflict; reread before writing");
			files.set(path, { bytes: Buffer.from(text), mtimeMs: NOW });
			host.afterWrite?.(path);
			return { text, sha256: sha(text) };
		},
		"files.ensureDirectory": () => ({ created: true }),
	};
	if (options.moveBatch) Object.assign(handlers, moveHandlers(files));
	host.capabilities = {
		async call(name, input) {
			host.calls.push({ name, input: input as Record<string, unknown> });
			const handler = handlers[name] ?? fail(`Plugin capability is not registered: ${name}`);
			return handler(input as HostInput);
		},
	};
	return host;
}

/** The index's read port over the same in-memory Vault. */
export function indexFiles(host: FakeHost): KnowledgeIndexFiles {
	const entries = (directory: string) => {
		const prefix = directory ? `${directory}/` : "";
		const names = new Map<string, "file" | "directory">();
		for (const path of host.files.keys()) {
			if (!path.startsWith(prefix)) continue;
			const [name, ...rest] = path.slice(prefix.length).split("/");
			if (name) names.set(name, rest.length > 0 ? "directory" : "file");
		}
		return [...names].map(([name, kind]) => ({ name, kind }));
	};
	return {
		inspect: async () => ({ signature: "x" }),
		read: async () => fail("unused"),
		readBytes: async (path) => host.files.get(path)?.bytes ?? fail("missing", "ENOENT"),
		list: async (directory) => entries(directory),
		watch: null,
	};
}

export function tidyFor(host: FakeHost) {
	const owner = {
		run: <T>(work: () => Promise<T>) => work(),
		config: {
			readKnowledgeBinding: async () => BINDING,
			withKnowledgeBinding: <T>(_binding: KnowledgeBinding, work: () => T) => work(),
		},
		services: {
			getKnowledgeService: async () => ({
				request: async (op: string, args?: object) =>
					op === "tidyPlan" ? runTidyPlan({ files: indexFiles(host), revision: 9 }, args ?? {}) : {},
			}),
		},
	};
	return createKnowledgeTidy(owner as never, host.capabilities, "state-root");
}

export const text = (host: FakeHost, path: string) => host.files.get(path)?.bytes.toString("utf8");
export const writes = (host: FakeHost) =>
	host.calls.filter((call) => call.name === "files.writeText").map((call) => call.input.path);
