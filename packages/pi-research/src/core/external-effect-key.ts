import { digestJson } from "@gyoungwe/node-runtime/digest";

/** Stable key for an external side effect; raw arguments and credentials stay out of receipts. */
export function externalEffectKey(namespace: string, identity: unknown): string {
	if (!namespace.trim()) throw new Error("external effect namespace is required");
	return `${namespace.trim()}:${digestJson(identity)}`;
}
