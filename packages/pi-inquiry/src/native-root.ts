import { AsyncLocalStorage } from "node:async_hooks";
import type { Stats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { readBinaryStateFile } from "@gyoungwe/node-runtime/binary-state-read";
import { isRecord } from "@gyoungwe/node-runtime/json-guard";
import { canonicalizePath } from "@gyoungwe/node-runtime/path-safety";
import { pickSettingWithLegacy } from "@gyoungwe/node-runtime/pi-settings";
import type { RootDescription, RuntimePorts } from "./ports.js";

/** Node adapter of the ledger runtime: one live caller per tool call, roots re-checked on every port call. */
export interface Root {
	readonly path: string;
	readonly workspace: string;
	readonly workspaceIdentity: Stats;
	identity?: Stats;
	readonly explicit: boolean;
	/** Set when `path` is the pre-1.0 `runs/.drone-inquiry` directory; the full entry moves it here. */
	readonly migrateTo?: string;
}
export interface Caller {
	readonly root: Root;
	readonly context: ExtensionToolContext;
	readonly signal: AbortSignal;
	readonly scope: {
		readonly kind: "session";
		readonly workspaceId: string;
		readonly workspaceDirectory: string;
		readonly sessionId: string;
	};
}
/** Test/embedding seams; standard Pi reads `pi-inquiry.dir` from settings instead. */
export interface NativeInquiryOptions {
	readonly stateDirectory?: string;
	readonly leaseDirectory?: string;
}
export type PortHandler = (name: string, input: unknown, caller: Caller) => Promise<unknown> | undefined;
export const HANDLES = {
	json: "native-inquiry-json",
	binary: "native-inquiry-binary",
	files: "workspace-files",
} as const;
export const projectDirectory = (workspace: string) => join(workspace, ".pi", "pi-inquiry");
export const legacyDirectory = (workspace: string) => join(workspace, "runs", ".drone-inquiry");
export const canonicalId = (path: string) =>
	process.platform === "darwin" || process.platform === "win32"
		? path.replaceAll("\\", "/").toLowerCase()
		: path;

/** `PI_INQUIRY_DIR` > project settings > global settings (conventions section 1). */
export function configuredDirectory(pi: ExtensionAPI): string | undefined {
	const raw = pi.getSettings();
	const own = isRecord(raw) && isRecord(raw["pi-inquiry"]) ? raw["pi-inquiry"] : {};
	return pickSettingWithLegacy({ env: process.env, settings: own, key: "dir", envName: "PI_INQUIRY_DIR" });
}

async function realDirectory(path: string): Promise<boolean> {
	try {
		const stats = await lstat(path);
		if (!stats.isDirectory() || stats.isSymbolicLink())
			throw new Error(`Inquiry state path is not a real directory: ${path}`);
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

/** Configured directory, else `<workspace>/.pi/pi-inquiry`, read in place from the legacy directory until moved. */
export async function selectRoot(workspace: string, configured: string | undefined): Promise<Root> {
	const workspaceIdentity = await lstat(workspace);
	if (configured) return { path: await realpath(configured), workspace, workspaceIdentity, explicit: true };
	const target = projectDirectory(workspace),
		legacy = legacyDirectory(workspace);
	if (!(await realDirectory(target)) && (await realDirectory(legacy)))
		return { path: legacy, workspace, workspaceIdentity, explicit: false, migrateTo: target };
	return { path: target, workspace, workspaceIdentity, explicit: false };
}

export async function verifyRoot(root: Root): Promise<void> {
	const workspace = await lstat(root.workspace);
	if (
		!workspace.isDirectory() ||
		workspace.dev !== root.workspaceIdentity.dev ||
		workspace.ino !== root.workspaceIdentity.ino
	)
		throw new Error("Native Inquiry workspace directory changed");
	let current: Stats;
	try {
		current = await lstat(root.path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		if (root.identity) throw new Error("Native Inquiry root disappeared", { cause: error });
		return;
	}
	if (!current.isDirectory() || current.isSymbolicLink())
		throw new Error("Native Inquiry root must be a real directory");
	if (root.identity && (current.dev !== root.identity.dev || current.ino !== root.identity.ino))
		throw new Error("Native Inquiry root changed after selection");
	root.identity = current;
}

export async function rootPath(root: Root, value: string): Promise<string> {
	if (
		isAbsolute(value) ||
		value.includes("\\") ||
		value.includes("\0") ||
		(value !== "" && value.split("/").some((part) => !part || part === "." || part === ".."))
	)
		throw new Error("Expected a confined root-relative Inquiry path");
	await verifyRoot(root);
	const target = join(root.path, value);
	let current = root.path,
		complete = true;
	for (const part of value ? value.split("/") : []) {
		current = join(current, part);
		try {
			if ((await lstat(current)).isSymbolicLink())
				throw new Error("Native Inquiry paths do not follow symlinks");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			complete = false;
			break;
		}
	}
	const actual = complete ? await realpath(target) : await canonicalizePath(target);
	const suffix = relative(root.path, actual);
	if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(`..${sep}`))
		throw new Error("Native Inquiry path escaped its root");
	return actual;
}

export async function liveCaller(caller: Caller, abort: AbortSignal): Promise<void> {
	caller.signal.throwIfAborted();
	abort.throwIfAborted();
	const workspace = await realpath(caller.context.cwd);
	if (
		workspace !== caller.scope.workspaceDirectory ||
		canonicalId(workspace) !== caller.scope.workspaceId ||
		caller.context.sessionManager.getSessionId() !== caller.scope.sessionId
	)
		throw new Error("Native Inquiry caller or workspace changed");
	await verifyRoot(caller.root);
}

export const readAccess = (caller: Caller) => ({
	resolvePath: (value: string) => rootPath(caller.root, value),
	checkRoot: () => verifyRoot(caller.root),
});

async function readJson(name: string, input: unknown, caller: Caller) {
	const request = input as { root: string; path: string };
	if (request.root !== (name === "state.readJson" ? HANDLES.json : HANDLES.binary))
		throw new Error("Native Inquiry root handle was not granted");
	const raw = await readBinaryStateFile(request.path, readAccess(caller));
	if (name === "state.readBinary" || raw.kind === "missing") return raw;
	const bytes = Buffer.from(raw.base64, "base64");
	if (bytes.length > 1024 * 1024) throw new Error("Native Inquiry JSON metadata exceeds 1 MiB");
	try {
		return {
			kind: "value",
			value: JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")),
			version: raw.version,
		};
	} catch (error) {
		throw new Error("Native Inquiry JSON state is corrupt", { cause: error });
	}
}

function describeRoots(caller: Caller): RootDescription[] {
	const path = caller.root.path;
	return [
		{ handle: HANDLES.json, kind: "state", path, access: "read-write" },
		{ handle: HANDLES.binary, kind: "binary-state", path, access: "read-write" },
		{ handle: HANDLES.files, kind: "files", path: caller.scope.workspaceDirectory, access: "read-write" },
	];
}

/** Ports and per-call scope shared by both entries; the full entry adds its write handler and migration. */
export function createNativeHost(
	configured: () => string | undefined,
	writes?: PortHandler,
	prepare?: (root: Root, context: ExtensionToolContext) => Promise<Root>,
) {
	const calls = new AsyncLocalStorage<Caller>(),
		abort = new AbortController(),
		pending = new Set<Promise<unknown>>();
	const capabilities: RuntimePorts = {
		async call(name, input, signal) {
			const parent = calls.getStore();
			if (!parent) throw new Error("Native Inquiry port has no actual caller");
			const caller = signal ? { ...parent, signal: AbortSignal.any([parent.signal, signal]) } : parent;
			await liveCaller(caller, abort.signal);
			if (name === "caller.scope") return { ...caller.scope };
			if (name === "roots.describe") return describeRoots(caller);
			if (name === "state.readJson" || name === "state.readBinary") {
				const value = await readJson(name, input, caller);
				await liveCaller(caller, abort.signal);
				return value;
			}
			const handled = writes?.(name, input, caller);
			if (handled) return handled;
			throw new Error(`Native Inquiry capability is unavailable: ${name}`);
		},
	};
	const run = <T>(
		context: ExtensionToolContext,
		signal: AbortSignal | undefined,
		execute: (caller: Caller) => Promise<T>,
	) => {
		const running = (async () => {
			const workspace = await realpath(context.cwd),
				selected = await selectRoot(workspace, configured()),
				root = prepare ? await prepare(selected, context) : selected;
			await verifyRoot(root);
			const caller: Caller = {
				root,
				context,
				signal: signal ? AbortSignal.any([abort.signal, signal]) : abort.signal,
				scope: {
					kind: "session",
					workspaceId: canonicalId(workspace),
					workspaceDirectory: workspace,
					sessionId: context.sessionManager.getSessionId(),
				},
			};
			await liveCaller(caller, abort.signal);
			return calls.run(caller, () => execute(caller));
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
		run: <T>(
			context: ExtensionToolContext,
			signal: AbortSignal | undefined,
			execute: (signal: AbortSignal) => Promise<T>,
		) => run(context, signal, (caller) => execute(caller.signal)),
		current: () => calls.getStore(),
		signal: abort.signal,
		async close(reason: string) {
			abort.abort(new Error(reason));
			await Promise.allSettled([...pending]);
		},
	};
}
export type NativeHost = ReturnType<typeof createNativeHost>;
