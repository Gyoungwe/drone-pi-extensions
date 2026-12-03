import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SETTINGS_KEY } from "../core/settings.js";

/** Tool group shown by Pi (convention §4). */
export const NAMESPACE = {
	name: SETTINGS_KEY,
	description:
		"Local knowledge Vault: search, read and cite notes, topic memory, Wiki review and WebDAV sync.",
} as const;

export interface ToolAnnotations {
	readonly readOnlyHint: boolean;
	readonly destructiveHint: boolean;
	readonly openWorldHint: boolean;
}

export const READ_ONLY: ToolAnnotations = {
	readOnlyHint: true,
	destructiveHint: false,
	openWorldHint: false,
};
const WRITE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

/** Annotations of the full entry's tools; anything not listed here is a plain write. */
export const WRITE_ANNOTATIONS: Readonly<Record<string, ToolAnnotations>> = {
	research_propose_wiki_update: { ...WRITE, destructiveHint: true },
	research_delegate_knowledge: { ...WRITE, openWorldHint: true },
	knowledge_cloud_sync: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
};

/**
 * Plain Pi keeps `tool_search` off, so every tool is `direct`; Drone's own UI-only metadata is gone.
 */
export function withMeta<T extends object>(definition: T & { name: string }, annotations: ToolAnnotations) {
	return { ...definition, annotations, namespace: NAMESPACE, exposure: "direct" as const };
}

export function writeAnnotations(name: string): ToolAnnotations {
	return WRITE_ANNOTATIONS[name] ?? WRITE;
}

/** A `pi` whose `registerTool` marks every tool read-only; the read-only entry registers through it. */
export function readOnlyPi<P extends { registerTool(definition: object): void }>(pi: P): P {
	return new Proxy(pi, {
		get(target, property) {
			if (property === "registerTool")
				return (definition: { name: string }) => target.registerTool(withMeta(definition, READ_ONLY));
			return Reflect.get(target, property, target);
		},
	});
}

/**
 * Our tools take JSON-schema literals and return `{ content, details }`; Pi's `ToolDefinition`
 * types them through TypeBox generics, so this is the one place that crosses that boundary.
 */
export function piTool(definition: object): ToolDefinition {
	return definition as ToolDefinition;
}
