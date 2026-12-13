import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

/** Tool grouping and default exposure for every pi-core tool (conventions §4). */
export const NAMESPACE = {
	name: "pi-core",
	description:
		"Task authorization and progress, questions to the user, the task list and long-term memory (待办事项/工作台/记忆).",
	aliases: ["待办", "任务", "记忆", "工作台", "todo", "memory"],
} as const;

/** Plain Pi keeps `tool_search` off by default, so every pi-core tool is `direct`. */
export function toolMeta(readOnly: boolean, destructive = false) {
	return {
		annotations: { readOnlyHint: readOnly, destructiveHint: destructive, openWorldHint: false },
		namespace: NAMESPACE,
		exposure: "direct",
	} as const satisfies Partial<ToolDefinition>;
}

/** `details` is a plain object with `v` first; the text content is the same object as JSON. */
export function versioned<Details extends object>(details: Details, text?: string) {
	const value = { v: 1 as const, ...details };
	return {
		content: [{ type: "text" as const, text: text ?? JSON.stringify(value, null, 2) }],
		details: value,
	};
}
