import {
	isSha256,
	canonicalJson as runtimeCanonicalJson,
	digestJson as runtimeDigestJson,
	sha256Hex,
} from "@gyoungwe/node-runtime/digest";

export { isSha256, sha256Hex };

/** Deterministic JSON used by every evidence digest. */
export function stableJson(value: unknown): string {
	return runtimeCanonicalJson(value, { undefinedInObject: "null" });
}

export function canonicalJson(value: unknown): string {
	return `${stableJson(value)}\n`;
}

export function digestJson(value: unknown): string {
	return runtimeDigestJson(value, { undefinedInObject: "null", trailingNewline: true });
}
