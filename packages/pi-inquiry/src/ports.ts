/**
 * Storage ports between the ledger runtime and the Node adapter (native-root.ts / native-writes.ts).
 * The runtime only names roots by handle; every call re-checks the live caller and root.
 */
export type CallerScope =
	| { readonly kind: "application" }
	| { readonly kind: "workspace"; readonly workspaceId: string; readonly workspaceDirectory: string }
	| {
			readonly kind: "session";
			readonly workspaceId: string;
			readonly workspaceDirectory: string;
			readonly sessionId: string;
	  };
export type WorkspaceScope = Exclude<CallerScope, { kind: "application" }>;
export interface RuntimePorts {
	/** A local signal only narrows this call. */
	call(name: string, input: unknown, signal?: AbortSignal): Promise<unknown>;
}
export interface RootDescription {
	readonly handle: string;
	readonly kind: "state" | "files" | "binary-state";
	readonly path: string;
	readonly access: "read" | "read-write";
}
/** Versions are SHA-256 of the raw stored bytes, never a domain revision. */
export type StateReadResult =
	| { readonly kind: "missing"; readonly version: null }
	| { readonly kind: "value"; readonly value: unknown; readonly version: string };
export type BinaryStateReadResult =
	| { readonly kind: "missing"; readonly version: null }
	| { readonly kind: "value"; readonly base64: string; readonly version: string };
export interface StateWriteInput {
	readonly root: string;
	readonly path: string;
	readonly value: unknown;
	/** null creates only a missing file. */
	readonly expectedVersion: string | null;
}
export interface BinaryStateWriteInput {
	readonly root: string;
	readonly path: string;
	readonly base64: string;
	readonly expectedVersion: string | null;
	readonly assertAbsent: readonly string[];
}
