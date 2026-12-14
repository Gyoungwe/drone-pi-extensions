import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

export const isRecord = (v: unknown): v is Record<string, unknown> =>
	v !== null && typeof v === "object" && !Array.isArray(v);

export function asRecord(v: unknown, label: string): Record<string, unknown> {
	if (!isRecord(v)) throw new Error(`${label} must be an object`);
	return v;
}

export function readBoundedText(
	v: unknown,
	label: string,
	opts: { readonly maxLength?: number; readonly normalize?: boolean; readonly requireString?: boolean } = {},
): string {
	if (opts.requireString && typeof v !== "string") throw new Error(`${label} must be a non-empty string`);
	const raw = String(v ?? "");
	const text = opts.normalize ? raw.normalize("NFKC").replaceAll(/\s+/g, " ").trim() : raw.trim();
	if (!text || text.length > (opts.maxLength ?? 256) || text.includes("\u0000"))
		throw new Error(`${label} must be a non-empty bounded string`);
	return text;
}

export const readText = (v: unknown, label: string, maxLength = 256): string =>
	readBoundedText(v, label, { maxLength, normalize: true });

export function stripBom(raw: string): string {
	return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function parseJson<T = unknown>(raw: string): T {
	return JSON.parse(stripBom(raw)) as T;
}

export function parseJsonObject(raw: string, label = "JSON value"): Record<string, unknown> {
	return asRecord(parseJson<unknown>(raw), label);
}

export function readJsonSafe<T = unknown>(filePath: string): T | undefined {
	try {
		return parseJson<T>(readFileSync(filePath, "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}

export async function readJsonIfExists<T = unknown>(filePath: string): Promise<T | undefined> {
	try {
		return parseJson<T>(await readFile(filePath, "utf8"));
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
}
