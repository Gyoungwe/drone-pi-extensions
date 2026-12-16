import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readCoreSettings } from "../settings.js";
import { type GroomPreview, groomApply, groomPreview } from "./groom.js";
import { JOURNAL_RECONCILED_TOPIC, reconcileOfflineJobs } from "./journal.js";
import type { MemoryLayer, MemoryLocation } from "./locations.js";

export const GROOM_COMMAND = "memory-groom";
export const GROOM_PREVIEW_TOPIC = "pi-core:memory.groom.preview" as const;
export const GROOM_SUGGESTED_TOPIC = "pi-core:memory.groom.suggested" as const;
/** Idle gate: suggest grooming only after this long without a new turn, once per session. */
export const GROOM_IDLE_MS = 120_000;
const CLIP = 400;

const clip = (text: string) => (text.length > CLIP ? `${text.slice(0, CLIP)}…` : text);

function location(
	pi: Pick<ExtensionAPI, "getSettings">,
	ctx: ExtensionContext,
	layer: MemoryLayer,
): MemoryLocation {
	return { layer, projectPath: ctx.cwd, globalDir: readCoreSettings(pi.getSettings()).globalMemoryDir };
}

function previews(
	pi: Pick<ExtensionAPI, "getSettings">,
	ctx: ExtensionContext,
	layers: readonly MemoryLayer[],
) {
	return layers.map((layer) => groomPreview(location(pi, ctx, layer)));
}

/** Human-readable preview: every suggestion with id, baseline hash, protection and a clipped diff. */
export function formatGroomPreview(list: readonly GroomPreview[]): string {
	const lines: string[] = [];
	for (const preview of list) {
		for (const s of preview.suggestions) {
			lines.push(
				`[${preview.layer}] ${s.id} ${s.action}${s.userProtected ? " (user-protected: cannot be applied)" : ""}`,
				`  ${s.reason}`,
				`  files: ${s.affectedFiles.join(", ")}  baselineHash: ${s.baselineHash}`,
				`  - before: ${clip(s.before).replaceAll("\n", "\n    ")}`,
				`  + after: ${clip(s.after).replaceAll("\n", "\n    ") || "(removed)"}`,
			);
		}
	}
	if (!lines.length) return "Memory grooming: nothing to suggest.";
	return `Memory grooming preview (nothing was changed). Apply one item with /${GROOM_COMMAND} apply <layer> <id> <baselineHash>.\n${lines.join("\n")}`;
}

function output(
	ctx: ExtensionCommandContext,
	text: string,
	json: unknown,
	level: "info" | "warning" = "info",
) {
	if (ctx.mode === "print" || ctx.mode === "json") console.log(JSON.stringify(json));
	else ctx.ui.notify(text, level);
}

async function runGroomCommand(pi: ExtensionAPI, args: string, ctx: ExtensionCommandContext) {
	if (!ctx.isProjectTrusted()) {
		output(
			ctx,
			"memory grooming is only available in trusted projects",
			{ v: 1, error: "untrusted" },
			"warning",
		);
		return;
	}
	const [verb, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
	if (verb === "apply") {
		const [layer, id, baselineHash] = rest;
		if ((layer !== "project" && layer !== "global") || !id || !baselineHash) {
			output(
				ctx,
				`usage: /${GROOM_COMMAND} apply <project|global> <id> <baselineHash>`,
				{ v: 1, error: "usage" },
				"warning",
			);
			return;
		}
		try {
			const result = groomApply(location(pi, ctx, layer), { id, baselineHash });
			output(
				ctx,
				`Applied ${result.action} ${id} (revisions ${result.revisionIds.join(", ")}; undo with memory_save "undo").`,
				result,
			);
		} catch (error) {
			const code = (error as { code?: string }).code ?? "GROOM_INVALID";
			output(ctx, `Not applied (${code}): ${(error as Error).message}`, { v: 1, error: code }, "warning");
		}
		return;
	}
	const layers: MemoryLayer[] = verb === "project" || verb === "global" ? [verb] : ["project", "global"];
	const list = previews(pi, ctx, layers);
	pi.events.emit(GROOM_PREVIEW_TOPIC, { v: 1, projectPath: ctx.cwd, previews: list });
	output(ctx, formatGroomPreview(list), { v: 1, previews: list });
}

function bookOfflineJobs(pi: ExtensionAPI, ctx: ExtensionContext) {
	if (!ctx.isProjectTrusted()) return;
	try {
		const result = reconcileOfflineJobs({
			projectPath: ctx.cwd,
			sessionId: ctx.sessionManager.getSessionId(),
		});
		if (!result.added.length) return;
		pi.events.emit(JOURNAL_RECONCILED_TOPIC, {
			v: 1,
			projectPath: ctx.cwd,
			projectId: result.projectId,
			added: result.added,
		});
		if (ctx.hasUI) {
			const names = result.added.slice(0, 5).map((r) => `${r.title || r.taskId} (${r.host}: ${r.status})`);
			const more = result.added.length > 5 ? ` … +${result.added.length - 5}` : "";
			ctx.ui.notify(
				`pi-core: ${result.added.length} background job(s) finished while away: ${names.join("; ")}${more}`,
				"info",
			);
		}
	} catch {
		// Journal problems (symlinks, permissions) never block a session; nothing is written then.
	}
}

/** `/memory-groom`, the idle grooming nudge and the Track 3 offline-job booking on `session_start`. */
export function registerMemoryMaintenance(
	pi: ExtensionAPI,
	{ idleMs = GROOM_IDLE_MS }: { idleMs?: number } = {},
) {
	pi.registerCommand(GROOM_COMMAND, {
		description:
			"Preview closed-set memory grooming suggestions (merge / supersede / compress); never writes unless you run `apply`",
		handler: (args, ctx) => runGroomCommand(pi, args, ctx),
	});
	let timer: ReturnType<typeof setTimeout> | undefined;
	const nudged = new Set<string>();
	const cancel = () => {
		if (timer) clearTimeout(timer);
		timer = undefined;
	};
	pi.on("session_start", (_event, ctx) => bookOfflineJobs(pi, ctx));
	pi.on("agent_start", cancel);
	pi.on("session_shutdown", cancel);
	pi.on("agent_end", (_event, ctx) => {
		cancel();
		const sessionId = ctx.sessionManager.getSessionId();
		if (nudged.has(sessionId) || !ctx.isProjectTrusted()) return;
		timer = setTimeout(() => {
			timer = undefined;
			try {
				const list = previews(pi, ctx, ["project", "global"]);
				const applicable = list.flatMap((p) => p.suggestions).filter((s) => !s.userProtected).length;
				if (!applicable) return;
				nudged.add(sessionId);
				pi.events.emit(GROOM_SUGGESTED_TOPIC, { v: 1, projectPath: ctx.cwd, applicable });
				if (ctx.hasUI)
					ctx.ui.notify(
						`pi-core: ${applicable} memory grooming suggestion(s); run /${GROOM_COMMAND} to preview.`,
						"info",
					);
			} catch {
				// A stale context after the session ended: skip the nudge.
			}
		}, idleMs);
		(timer as { unref?: () => void }).unref?.();
	});
}
