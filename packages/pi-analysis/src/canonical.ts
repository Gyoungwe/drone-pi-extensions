import { canonicalJson, digestJson } from "@gyoungwe/node-runtime/digest";

export function canonicalPlanJson(value: unknown): string {
	return canonicalJson(value);
}

export function scientificPlanHash(content: Readonly<Record<string, unknown>>): string {
	return digestJson(content);
}
