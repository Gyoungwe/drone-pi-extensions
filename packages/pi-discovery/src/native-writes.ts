import { lstat, mkdir, realpath, rename } from "node:fs/promises";
import { dirname } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeJsonStateFile } from "@gyoungwe/node-runtime/binary-state-write";
import { PluginResourceReservations } from "@gyoungwe/node-runtime/reservations";
import { createExecutionPorts } from "./native-execution.js";
import { type DiscoverySettings, HANDLE, type NativeCaller, type PortHandler } from "./native-host.js";
import { filePath } from "./native-state.js";
import type { StateWriteInput } from "./runtime-ports.js";

const untrusted =
	"Discovery keeps its journals in <project>/.pi/pi-discovery; trust this project before writing to it";
const INQUIRY_RECORD = "pi-inquiry:record";

interface WriteState {
	readonly reservations: PluginResourceReservations;
	cleanupFailure?: unknown;
}

/**
 * CAS JSON write through node-runtime's writer. Discovery keeps its own semantics: no write queue, no lease
 * assertion on the target (reservation is a separate port), abort checks only, and its own error wording.
 */
function writeState(state: WriteState, caller: NativeCaller, input: StateWriteInput) {
	if (input.root !== HANDLE) throw new Error("Discovery state root was not granted for this caller");
	if (!input.path.endsWith(".json")) throw new Error("Discovery state writes require JSON files");
	return writeJsonStateFile(input, {
		tooLarge: "Discovery JSON state exceeds 1 MiB",
		signal: caller.signal,
		serialize: (operation) => operation(),
		prepare: () => ({
			resolvePath: (path) => filePath(caller.root, path),
			checkRoot: async () => undefined,
			checkWrite: async () => caller.signal.throwIfAborted(),
			assertReserved: () => undefined,
			conflictError: () => new Error("Discovery state version conflict"),
			cleanupFailed: (error) => {
				state.cleanupFailure = error;
			},
		}),
	});
}

async function reserve(state: WriteState, caller: NativeCaller, input: { root: string; path: string }) {
	if (input.root !== HANDLE) throw new Error("Discovery state root was not granted for this caller");
	const directory = await realpath(await filePath(caller.root, input.path));
	if (!(await lstat(directory)).isDirectory()) throw new Error("State writer requires an existing directory");
	state.reservations.reserve("state-writers", [directory]);
	return { reserved: true };
}

/** pi-inquiry answers `pi-inquiry:record` v1 under its own session context; nobody answering means it is not loaded. */
async function recordInquiry(
	pi: ExtensionAPI,
	caller: NativeCaller,
	input: { kind: string; record: unknown },
) {
	let reply: Promise<unknown> | undefined;
	pi.events.emit(INQUIRY_RECORD, {
		v: 1,
		kind: input.kind,
		record: input.record,
		signal: caller.signal,
		reply: (value: Promise<unknown>) => {
			reply = value;
		},
	});
	if (!reply)
		throw new Error("Inquiry is not loaded: install @gyoungwe/pi-inquiry to record discovery questions");
	return reply;
}

/** Move a pre-1.0 `runs/.drone-discovery` to `.pi/pi-discovery` with one rename; nothing is rewritten. */
async function migrate(state: WriteState, caller: NativeCaller): Promise<NativeCaller> {
	if (caller.explicit || !caller.migrateTo) return caller;
	if (!caller.context.isProjectTrusted()) throw new Error(untrusted);
	const detail = `Move the discovery journals\n${caller.root}\nto\n${caller.migrateTo}\n(one rename; nothing is rewritten).`;
	if (!caller.context.hasUI || !(await caller.context.ui.confirm("Move discovery journals", detail)))
		throw new Error("Discovery journal migration to .pi/pi-discovery was not approved");
	const legacy = await realpath(caller.root);
	state.reservations.reserve("state-writers", [legacy]);
	await mkdir(dirname(caller.migrateTo), { recursive: true, mode: 0o700 });
	if ((await lstat(dirname(caller.migrateTo))).isSymbolicLink())
		throw new Error("Project .pi directory is a symlink");
	await rename(legacy, caller.migrateTo);
	return { ...caller, root: caller.migrateTo, migrateTo: undefined };
}

/** Create `<project>/.pi/pi-discovery` when binding; a configured directory must already exist. */
async function ensureRoot(caller: NativeCaller) {
	if (caller.explicit) return;
	if (!caller.context.isProjectTrusted()) throw new Error(untrusted);
	for (const directory of [dirname(caller.root), caller.root]) {
		caller.signal.throwIfAborted();
		await mkdir(directory, { recursive: true, mode: 0o700 });
		if ((await lstat(directory)).isSymbolicLink()) throw new Error("Discovery state path contains a symlink");
	}
}

/** Write ports of the full entry: lease, atomic CAS JSON writes, execution, migration and the Inquiry topic. */
export function createNativeWrites(
	pi: ExtensionAPI,
	settings: () => DiscoverySettings,
	options: { leaseDirectory?: string; container?: Omit<DiscoverySettings, "dir"> },
) {
	const state: WriteState = { reservations: new PluginResourceReservations(options.leaseDirectory) };
	const execution = createExecutionPorts(
		() => ({ ...settings(), ...options.container }),
		options.leaseDirectory,
	);
	const handler: PortHandler = (name, input, caller) => {
		if (name === "state.reserve") return reserve(state, caller, input as { root: string; path: string });
		if (name === "state.writeJson") return writeState(state, caller, input as StateWriteInput);
		if (name === "inquiry.record")
			return recordInquiry(pi, caller, input as { kind: string; record: unknown });
		if (name.startsWith("execution.")) return execution.call(name, input, caller);
	};
	return {
		handler,
		prepare: (caller: NativeCaller) => migrate(state, caller),
		ensureRoot,
		async dispose() {
			await execution.drain();
			if (state.cleanupFailure)
				throw new Error("Discovery state cleanup failed; writer lease retained", {
					cause: state.cleanupFailure,
				});
			state.reservations.dispose();
		},
	};
}
