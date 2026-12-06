import {
	canonicalJson as runtimeCanonicalJson,
	isSha256 as runtimeIsSha256,
	sha256Hex as runtimeSha256Hex,
} from "@gyoungwe/node-runtime/digest";

export const sha256Hex: (value: string | Uint8Array) => string = runtimeSha256Hex;
export function isSha256(value: unknown): value is string {
	return runtimeIsSha256(value);
}

/** Deterministic JSON used by every evidence digest. */
export function stableJson(value: unknown): string {
	return runtimeCanonicalJson(value, { undefinedInObject: "null" });
}

export function canonicalJson(value: unknown): string {
	return `${stableJson(value)}\n`;
}

export function digestJson(value: unknown): string {
	return sha256Hex(canonicalJson(value));
}
