import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { filePath, read } from "./native-state.js";
import type { RuntimePorts } from "./runtime-ports.js";

/** Node adapter shared by both entries: per-call caller scope, state root selection and read ports. */
export interface NativeCaller {
	readonly scope: {
		readonly kind: "session";
		readonly workspaceId: string;
		readonly workspaceDirectory: string;
		readonly sessionId: string;
	};
	readonly signal: AbortSignal;
	readonly root: string;
	readonly explicit: boolean;
	/** Set when `root` is the pre-1.0 `runs/.drone-discovery` directory; the full entry moves it here. */
	readonly migrateTo?: string;
	readonly context: ExtensionToolContext;
}
export type PortHandler = (
	name: string,
	input: unknown,
	caller: NativeCaller,
) => Promise<unknown> | undefined;
/** Test/embedding seams; standard Pi reads the `pi-discovery` settings instead. */
export interface NativeDiscoveryOptions {
	readonly stateDirectory?: string;
	readonly leaseDirectory?: string;
	readonly container?: {
		readonly runtime?: "docker" | "podman";
		readonly pythonImage?: string;
		readonly rImage?: string;
	};
}
export interface DiscoverySettings {
	readonly dir?: string;
	readonly containerRuntime?: "docker" | "podman";
	readonly pythonImage?: string;
	readonly rImage?: string;
}
export const HANDLE = "native-state";
export const projectDirectory = (workspace: string) => join(workspace, ".pi", "pi-discovery");
export const legacyDirectory = (workspace: string) => join(workspace, "runs", ".drone-discovery");
const canonicalId = (path: string) =>
	process.platform === "darwin" || process.platform === "win32"
		? path.replaceAll("\\", "/").toLowerCase()
		: path;

/** `PI_DISCOVERY_*` environment variables > project settings > global settings (conventions section 1). */
export function discoverySettings(pi: ExtensionAPI): DiscoverySettings {
	const stored = (pi.getSettings() as Record<string, unknown>)["pi-discovery"];
	const value = (stored && typeof stored === "object" ? stored : {}) as Record<string, unknown>;
	const pick = (key: string, env: string) => {
		const raw = process.env[env]?.trim() || value[key];
		return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
	};
	const runtime = pick("containerRuntime", "PI_DISCOVERY_CONTAINER_RUNTIME");
	if (runtime && runtime !== "docker" && runtime !== "podman")
		throw new Error("pi-discovery.containerRuntime must be docker or podman");
	return {
		dir: pick("dir", "PI_DISCOVERY_DIR"),
		containerRuntime: runtime as DiscoverySettings["containerRuntime"],
		pythonImage: pick("pythonImage", "PI_DISCOVERY_PYTHON_IMAGE"),
		rImage: pick("rImage", "PI_DISCOVERY_R_IMAGE"),
	};
}

async function realDirectory(path: string): Promise<boolean> {
	try {
		const stats = await lstat(path);
		if (stats.isSymbolicLink() || !stats.isDirectory())
			throw new Error(`Discovery state path is not a real directory: ${path}`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

async function selectRoot(workspace: string, workspaceId: string, configured: string | undefined) {
	if (configured) {
		const root = await realpath(configured);
		const stored = await read(root, "workspace-binding.json");
		if (stored.kind === "value" && (stored.value as { workspaceId?: unknown }).workspaceId !== workspaceId)
			throw new Error("Configured discovery directory belongs to another workspace");
		return { root, explicit: true };
	}
	const target = projectDirectory(workspace),
		legacy = legacyDirectory(workspace);
	await realDirectory(join(workspace, ".pi"));
	if (
		!(await realDirectory(target)) &&
		(await realDirectory(join(workspace, "runs"))) &&
		(await realDirectory(legacy))
	)
		return { root: legacy, explicit: false, migrateTo: target };
	return { root: target, explicit: false };
}

async function readPort(name: string, input: unknown, caller: NativeCaller): Promise<unknown> {
	if (name === "roots.describe") {
		if (!(await realDirectory(caller.root))) return [];
		return [{ handle: HANDLE, kind: "state", path: caller.root, access: "read-write" }];
	}
	const request = input as { root: string; path: string };
	if (request.root !== HANDLE) throw new Error("Discovery state root was not granted for this caller");
	if (name === "state.readJson") return read(caller.root, request.path);
	const directory = await filePath(caller.root, request.path);
	return Promise.all(
		(await readdir(directory)).map(async (entry) => ({
			name: entry,
			kind: (await lstat(join(directory, entry))).isDirectory() ? "directory" : "file",
		})),
	);
}

export function createNativeHost(
	configured: () => string | undefined,
	writes?: PortHandler,
	prepare?: (caller: NativeCaller) => Promise<NativeCaller>,
) {
	const calls = new AsyncLocalStorage<NativeCaller>(),
		abort = new AbortController(),
		pending = new Set<Promise<unknown>>();
	const capabilities: RuntimePorts = {
		async call(name, input, signal) {
			const actual = calls.getStore();
			if (!actual) throw new Error("Discovery port has no live native caller");
			const caller = signal ? { ...actual, signal: AbortSignal.any([actual.signal, signal]) } : actual;
			caller.signal.throwIfAborted();
			return calls.run(caller, async () => {
				if (name === "caller.scope") return { ...caller.scope };
				if (["roots.describe", "state.readJson", "state.list"].includes(name))
					return readPort(name, input, caller);
				const handled = writes?.(name, input, caller);
				if (handled) return handled;
				throw new Error(`Discovery native capability is unavailable: ${name}`);
			});
		},
	};
	const run = <T>(
		context: ExtensionToolContext,
		signal: AbortSignal | undefined,
		execute: (caller: NativeCaller) => Promise<T>,
	) => {
		const running = (async () => {
			const callerSignal = signal ? AbortSignal.any([abort.signal, signal]) : abort.signal;
			callerSignal.throwIfAborted();
			const workspace = await realpath(context.cwd),
				workspaceId = canonicalId(workspace);
			const selected: NativeCaller = {
				...(await selectRoot(workspace, workspaceId, configured())),
				scope: {
					kind: "session",
					workspaceId,
					workspaceDirectory: workspace,
					sessionId: context.sessionManager.getSessionId(),
				},
				signal: callerSignal,
				context,
			};
			const caller = prepare ? await prepare(selected) : selected;
			const result = await calls.run(caller, () => execute(caller));
			caller.signal.throwIfAborted();
			return result;
		})();
		pending.add(running);
		void running.then(
			() => pending.delete(running),
			() => pending.delete(running),
		);
		return running;
	};
	return {
		capabilities,
		run,
		signal: abort.signal,
		current: () => calls.getStore(),
		async close(reason: string) {
			abort.abort(new Error(reason));
			await Promise.allSettled([...pending]);
		},
	};
}
export type NativeHost = ReturnType<typeof createNativeHost>;
