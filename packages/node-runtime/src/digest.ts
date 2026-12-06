import { createHash } from "node:crypto";

export interface CanonicalJsonOptions {
	readonly undefinedInObject?: "omit" | "null";
}

export interface DigestJsonOptions extends CanonicalJsonOptions {
	readonly trailingNewline?: boolean;
}

/** Deterministic, valid JSON serialization with sorted object keys. */
export function canonicalJson(value: unknown, options: CanonicalJsonOptions = {}): string {
	if (value === null || typeof value !== "object") {
		const encoded = JSON.stringify(value);
		return encoded === undefined ? "null" : encoded;
	}
	const toJson = (value as { toJSON?: unknown }).toJSON;
	if (typeof toJson === "function") {
		const converted = toJson.call(value);
		if (converted !== value) return canonicalJson(converted, options);
	}
	if (Array.isArray(value)) {
		return `[${Array.from(value, (item) => canonicalJson(item, options)).join(",")}]`;
	}
	const record = value as Record<string, unknown>;
	const omitUndefined = options.undefinedInObject !== "null";
	const pairs: string[] = [];
	for (const key of Object.keys(record).sort()) {
		const entry = record[key];
		if (omitUndefined && (entry === undefined || typeof entry === "function" || typeof entry === "symbol")) {
			continue;
		}
		pairs.push(`${JSON.stringify(key)}:${canonicalJson(entry, options)}`);
	}
	return `{${pairs.join(",")}}`;
}

export function sha256Hex(value: string | Uint8Array): string {
	return createHash("sha256").update(value).digest("hex");
}

export function digestJson(value: unknown, options: DigestJsonOptions = {}): string {
	const serialized = canonicalJson(value, options);
	return sha256Hex(options.trailingNewline ? `${serialized}\n` : serialized);
}

export function isSha256(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{64}$/iu.test(value);
}
