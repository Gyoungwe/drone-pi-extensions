/**
 * Structural copies of the plugin-api 3.0.0 `runtime.ts` types these Node helpers use,
 * so this package carries no dependency on `@gyoungwe/plugin-api`.
 */
/** Raw binary versions are SHA-256 of the actual bytes, never a domain revision. */
export type PluginBinaryStateReadResult =
	| { readonly kind: "missing"; readonly version: null }
	| { readonly kind: "value"; readonly base64: string; readonly version: string };
export interface PluginBinaryStateWriteInput {
	readonly root: string;
	readonly path: string;
	/** Canonical standard base64, decoded length at most 4 MiB. */
	readonly base64: string;
	readonly expectedVersion: string | null;
	/** Same-root relative paths that must remain absent through the commit check. */
	readonly assertAbsent: readonly string[];
}
export interface PluginExecutionInput {
	readonly requestId: string;
	readonly language: "python" | "r";
	readonly code: string;
	readonly runDirectory: string;
	/** Exact already-cached image identity; mutable tags are not execution authority. */
	readonly image: string;
	readonly timeoutMs: number;
	readonly maxOutputBytes: number;
	readonly dataClassification: "public" | "internal" | "controlled" | "restricted";
}
export interface PluginExecutionReceipt {
	readonly id: string;
	readonly requestId: string;
	readonly language: "python" | "r";
	readonly codeSha256: string;
	readonly runDirectory: string;
	readonly image: string;
	readonly status: "accepted" | "succeeded" | "failed" | "cancelled" | "cleanup-failed";
	readonly acceptedAt: string;
	readonly finishedAt?: string;
	readonly exitCode?: number;
	readonly durationMs?: number;
	readonly producedBytes?: number;
}
export type PluginExecutionReceiptResult =
	| { readonly kind: "missing" }
	| { readonly kind: "value"; readonly receipt: PluginExecutionReceipt };
export interface PluginExecutionResult {
	readonly receipt: PluginExecutionReceipt;
	readonly result: {
		readonly exitCode: number;
		readonly durationMs: number;
		readonly producedBytes: number;
		readonly outputs: readonly {
			readonly text: string;
			readonly contentKind: "summary" | "plot" | "table" | "raw";
			readonly classification: "public" | "internal" | "controlled" | "restricted";
		}[];
	};
}
