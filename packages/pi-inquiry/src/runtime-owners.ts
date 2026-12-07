import { join } from "node:path";
import {
	type InquiryBindingState,
	InquiryLedgerOwner,
	type InquirySqliteEngine,
	inquiryBindingPath,
	parseInquiryBinding,
} from "./ledger-owner.js";
import type {
	BinaryStateReadResult,
	CallerScope,
	RootDescription,
	RuntimePorts,
	StateReadResult,
} from "./ports.js";

export interface RuntimeOwner {
	owner: InquiryLedgerOwner;
	root: string;
	metadataRoot: string;
}

function createBindingReaders(capabilities: RuntimePorts, engine: InquirySqliteEngine) {
	const lookup = async (
		scope: Exclude<CallerScope, { kind: "application" }>,
		available: readonly RootDescription[],
	): Promise<InquiryBindingState | null> => {
		const found: InquiryBindingState[] = [];
		const path = inquiryBindingPath();
		for (const root of available.filter((root) => root.kind === "state")) {
			const result = (await capabilities.call("state.readJson", {
				root: root.handle,
				path,
			})) as StateReadResult;
			const value = parseInquiryBinding(result, scope.workspaceId);
			if (value && result.kind === "value")
				found.push({ root: root.handle, path, value, version: result.version });
		}
		if (found.length > 1)
			throw new Error("Multiple approved Inquiry bindings match this workspace; no first-root adoption");
		return found[0] ?? null;
	};
	const inspect = async (root: RootDescription) => {
		for (const path of ["ledger.sqlite-wal", "ledger.sqlite-shm", "ledger.sqlite-journal"])
			if (
				(
					(await capabilities.call("state.readBinary", {
						root: root.handle,
						path,
					})) as BinaryStateReadResult
				).kind !== "missing"
			)
				throw new Error(`Inquiry SQLite sidecar must be closed before import: ${path}`);
		const raw = (await capabilities.call("state.readBinary", {
			root: root.handle,
			path: "ledger.sqlite",
		})) as BinaryStateReadResult;
		return {
			raw,
			metadata:
				raw.kind === "value"
					? engine.inspect({
							bytes: new Uint8Array(Buffer.from(raw.base64, "base64")),
							filePath: join(root.path, "ledger.sqlite"),
						})
					: null,
		};
	};
	return { lookup, inspect };
}

export function createRuntimeOwners({
	capabilities,
	owners,
	engine,
	followBinding = false,
}: {
	capabilities: RuntimePorts;
	owners: Map<string, RuntimeOwner>;
	engine: InquirySqliteEngine;
	/** The read-only entry never writes, so it simply reopens after the full entry changed the binding. */
	followBinding?: boolean;
}) {
	const { lookup, inspect } = createBindingReaders(capabilities, engine);
	const owned = async (
		scope: Exclude<CallerScope, { kind: "application" }>,
		available: readonly RootDescription[],
		reconcileMetadata = false,
	) => {
		const binding = await lookup(scope, available);
		if (!binding) throw new Error("Inquiry workspace needs an explicit root binding");
		const root = available.find(
			(root) => root.kind === "binary-state" && root.path === binding.value.binaryPath,
		);
		if (!root) throw new Error("Reselect the original bound Inquiry directory; saved paths grant no access");
		let current = owners.get(scope.workspaceId);
		if (current && (current.root !== root.handle || current.metadataRoot !== binding.root))
			throw new Error("Inquiry workspace already has another active root owner");
		if (current && current.owner.bindingVersion !== binding.version) {
			if (!reconcileMetadata && !followBinding)
				throw new Error("Inquiry metadata changed; explicit reconciliation is required");
			await current.owner.dispose();
			owners.delete(scope.workspaceId);
			current = undefined;
		}
		if (!current) {
			current = {
				owner: new InquiryLedgerOwner(engine, capabilities, binding, root),
				root: root.handle,
				metadataRoot: binding.root,
			};
			owners.set(scope.workspaceId, current);
		}
		return current.owner;
	};
	return { lookup, inspect, owned };
}
