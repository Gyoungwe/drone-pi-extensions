import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "@gyoungwe/node-runtime/schema";
import { DATA_COMPUTE_NAMESPACE, type EventBusLike } from "../contracts.js";

const parameters = Type.Object(
	{
		action: Type.Union([Type.Literal("probe"), Type.Literal("submit")]),
		host: Type.String(),
		root: Type.Optional(Type.String()),
		cwd: Type.Optional(Type.String()),
		command: Type.Optional(Type.String()),
		result: Type.Optional(Type.String()),
		resources: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export function makeDirectJobTool(events: EventBusLike): ToolDefinition<typeof parameters> {
	return {
		name: "direct_job",
		label: "Direct background job",
		namespace: DATA_COMPUTE_NAMESPACE,
		exposure: "deferred",
		annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
		description:
			"Run a background command on host=local (POSIX, bash permissions), or probe/submit on a registered scheduler-free remote host with mandatory one-time approval. Use host alias, user-selected absolute root, absolute cwd under root, complete command, optional relative output file result and informational resources. Returns job id for compute.job_finished waits. Never include secrets.（提交本地或远程后台计算作业）",
		parameters,
		async execute(_id, args, signal) {
			const details = await new Promise<unknown>((resolve, reject) => {
				const timeout = setTimeout(() => reject(Error("Direct jobs unavailable")), 3000);
				const claim = () => clearTimeout(timeout);
				const reply = (response: { ok: boolean; value?: unknown }) => {
					claim();
					if (response.ok) resolve(response.value);
					else reject(Error("Direct job denied or unavailable"));
				};
				events.emit("pi-lab-tools:direct-job/v1", {
					resources: "",
					result: "",
					...args,
					signal,
					claim,
					reply,
				});
			});
			return { content: [{ type: "text", text: JSON.stringify(details) }], details };
		},
	};
}
