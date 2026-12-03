import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { type BinaryStateWriteAccess, writeBinaryStateFile } from "@gyoungwe/node-runtime/binary-state";
import { PluginResourceReservations } from "@gyoungwe/node-runtime/reservations";
import { inquiryBindingPath } from "./ledger-owner.js";
import { filesPort } from "./native-files.js";
import {
	type Caller,
	HANDLES,
	legacyDirectory,
	liveCaller,
	type PortHandler,
	type Root,
	readAccess,
	selectRoot,
	verifyRoot,
} from "./native-root.js";
import type { BinaryStateWriteInput, StateReadResult, StateWriteInput } from "./ports.js";

const untrusted =
	"Inquiry keeps its ledger in <project>/.pi/pi-inquiry; trust this project before writing to it";

async function requireTrusted(context: ExtensionToolContext): Promise<void> {
	if (!context.isProjectTrusted()) throw new Error(untrusted);
}

async function repointBinding(
	file: string,
	previous: readonly string[],
	target: string,
	beforeWrite: () => Promise<void> = async () => undefined,
): Promise<void> {
	let text: string;
	try {
		text = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	const binding = JSON.parse(text) as { binaryPath?: unknown };
	if (!previous.includes(binding.binaryPath as string)) return;
	await beforeWrite();
	const updated = `${JSON.stringify({ ...binding, binaryPath: target }, null, 2)}\n`;
	const temporary = join(dirname(file), `.binding-${randomUUID()}.tmp`);
	await writeFile(temporary, updated, { flag: "wx", mode: 0o600 });
	await rename(temporary, file);
	if ((await readFile(file, "utf8")) !== updated)
		throw new Error("Migrated Inquiry binding did not read back");
}

interface WriteState {
	readonly abort: () => AbortSignal;
	readonly reservations: PluginResourceReservations;
	cleanupFailure?: unknown;
	tail: Promise<void>;
}

async function approve(state: WriteState, caller: Caller, title: string, detail: string) {
	await liveCaller(caller, state.abort());
	const shown = `Workspace: ${caller.scope.workspaceDirectory}\nCreator SDK session: ${caller.scope.sessionId}\nSelected directory: ${caller.root.path}\n${detail}`;
	if (!caller.context.hasUI || !(await caller.context.ui.confirm(title, shown, { signal: caller.signal })))
		throw new Error("Native Inquiry write was not approved");
	await liveCaller(caller, state.abort());
}

/** Create `<project>/.pi/pi-inquiry` on the first reservation; a configured directory must already exist. */
async function ensure(caller: Caller) {
	if (!caller.root.explicit) {
		await requireTrusted(caller.context);
		for (const directory of [join(caller.root.workspace, ".pi"), caller.root.path]) {
			caller.signal.throwIfAborted();
			try {
				const existing = await lstat(directory);
				if (!existing.isDirectory() || existing.isSymbolicLink())
					throw new Error("Native Inquiry state directory is not a real directory");
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				await mkdir(directory, { mode: 0o700 });
			}
		}
	}
	await verifyRoot(caller.root);
}

const access = (state: WriteState, caller: Caller): BinaryStateWriteAccess => ({
	...readAccess(caller),
	checkWrite: () => liveCaller(caller, state.abort()),
	assertReserved: (directory) => state.reservations.assertReserved("state-writers", directory),
	conflictError: () => Object.assign(new Error("Inquiry state version conflict"), { code: "ESTATECONFLICT" }),
	cleanupFailed: (error) => {
		state.cleanupFailure = error;
	},
});

function mutate<T>(state: WriteState, caller: Caller, execute: () => Promise<T>): Promise<T> {
	const value = state.tail.then(() => {
		caller.signal.throwIfAborted();
		return execute();
	});
	state.tail = value.then(
		() => undefined,
		() => undefined,
	);
	return value;
}

async function reserve(state: WriteState, caller: Caller, input: { root: string; path: string }) {
	if (![HANDLES.json, HANDLES.binary].includes(input.root as never) || input.path !== "")
		throw new Error("Native Inquiry reserves only the selected ledger directory");
	await approve(
		state,
		caller,
		"Reserve Inquiry writer",
		"Reserve the selected ledger directory for one writer. A missing project directory will be created. No ledger record is changed.",
	);
	await ensure(caller);
	await liveCaller(caller, state.abort());
	state.reservations.reserve("state-writers", [await realpath(caller.root.path)]);
	return { reserved: true };
}

async function writeJson(
	state: WriteState,
	caller: Caller,
	value: StateWriteInput,
): Promise<StateReadResult> {
	if (value.root !== HANDLES.json) throw new Error("Native Inquiry root handle was not granted");
	if (!value.path.endsWith(".json")) throw new Error("Native Inquiry JSON writes require a .json file");
	const text = `${JSON.stringify(value.value, null, 2)}\n`;
	if (Buffer.byteLength(text) > 1024 * 1024) throw new Error("Native Inquiry JSON metadata exceeds 1 MiB");
	await approve(
		state,
		caller,
		"Write Inquiry JSON metadata",
		`Root-relative path: ${JSON.stringify(value.path)}\nExpected SHA: ${JSON.stringify(value.expectedVersion)}\nProposed JSON:\n${text}`,
	);
	const raw = await writeBinaryStateFile(
		{
			path: value.path,
			base64: Buffer.from(text).toString("base64"),
			expectedVersion: value.expectedVersion,
			assertAbsent: [],
		},
		{
			signal: caller.signal,
			serialize: (operation) => mutate(state, caller, operation),
			prepare: () => access(state, caller),
		},
	);
	if (raw.kind !== "value") throw new Error("Native Inquiry JSON write has no readback");
	return {
		kind: "value",
		value: JSON.parse(Buffer.from(raw.base64, "base64").toString("utf8")),
		version: raw.version,
	};
}

function writeBinary(state: WriteState, caller: Caller, value: BinaryStateWriteInput) {
	if (value.root !== HANDLES.binary) throw new Error("Native Inquiry root handle was not granted");
	const bytes = Buffer.from(value.base64, "base64");
	const detail = `Root-relative path: ${JSON.stringify(value.path)}\nExpected SHA: ${JSON.stringify(value.expectedVersion)}\nNew SHA: ${createHash("sha256").update(bytes).digest("hex")}\nDecoded bytes: ${bytes.length}\nAssert absent: ${JSON.stringify(value.assertAbsent)}\nA post-commit cancellation requires explicit SHA reconciliation.`;
	return writeBinaryStateFile(value, {
		signal: caller.signal,
		serialize: async (operation) => {
			await approve(state, caller, "Replace Inquiry binary state", detail);
			return mutate(state, caller, operation);
		},
		prepare: () => access(state, caller),
	});
}

/**
 * Move a pre-1.0 `runs/.drone-inquiry` ledger to `.pi/pi-inquiry` with one same-filesystem rename under
 * the writer lease, then point its binding there. Nothing is copied, so no ledger byte can be lost.
 */
async function migrate(state: WriteState, root: Root, context: ExtensionToolContext): Promise<Root> {
	const target = root.migrateTo;
	if (!target) {
		// Finish a move interrupted between the rename and the binding update; otherwise the moved
		// ledger stays bound to the vanished legacy path and every call refuses it.
		if (!root.explicit)
			await repointBinding(
				join(root.path, inquiryBindingPath()),
				[legacyDirectory(root.workspace)],
				root.path,
				() => requireTrusted(context),
			);
		return root;
	}
	await requireTrusted(context);
	const legacy = await realpath(root.path);
	const detail = `Move the Inquiry ledger directory\n${legacy}\nto\n${target}\n(one rename; the binding is updated to the new path).`;
	if (!context.hasUI || !(await context.ui.confirm("Move Inquiry ledger", detail)))
		throw new Error("Inquiry ledger migration to .pi/pi-inquiry was not approved");
	state.reservations.reserve("state-writers", [legacy]);
	await mkdir(dirname(target), { recursive: true, mode: 0o700 });
	if ((await lstat(dirname(target))).isSymbolicLink()) throw new Error("Project .pi directory is a symlink");
	await rename(legacy, target);
	await repointBinding(join(target, inquiryBindingPath()), [legacy, root.path], target);
	return selectRoot(root.workspace, undefined);
}

/** Write ports of the full entry: approval, lazy directory creation, writer lease, CAS writes and readback. */
export function createNativeWrites(abort: () => AbortSignal, leaseDirectory?: string) {
	const state: WriteState = {
		abort,
		reservations: new PluginResourceReservations(leaseDirectory),
		tail: Promise.resolve(),
	};
	const handler: PortHandler = (name, input, caller) => {
		if (name === "state.reserve") return reserve(state, caller, input as { root: string; path: string });
		if (name === "state.writeJson") return writeJson(state, caller, input as StateWriteInput);
		if (name === "state.writeBinary") return writeBinary(state, caller, input as BinaryStateWriteInput);
		return filesPort(name, input, caller, (target, title, detail) => approve(state, target, title, detail));
	};
	return {
		handler,
		migrate: (root: Root, context: ExtensionToolContext) => migrate(state, root, context),
		async dispose() {
			await state.tail;
			if (state.cleanupFailure)
				throw new Error("Native Inquiry cleanup failed; writer lease retained", {
					cause: state.cleanupFailure,
				});
			state.reservations.dispose();
		},
	};
}
