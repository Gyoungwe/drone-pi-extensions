import type { ExtensionAPI, ExtensionContext, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "@gyoungwe/node-runtime/schema";
import { readCoreSettings } from "../settings.js";
import { toolMeta, versioned } from "../tools/shared.js";
import { addWorkbenchMemory, readWorkbench, WORKBENCH_ENTRY } from "../workbench.js";
import { announceChange, assertLayerAccess, type MemoryIdentity, requestMemoryIdentity } from "./context.js";
import { MEMORY_SOURCE_KINDS, MEMORY_TYPES } from "./entries.js";
import { assertSafeMemoryWrite, escapePromptTags, resolveMemoryClaim } from "./guard.js";
import { listMemorySummaryPage } from "./list.js";
import type { MemoryLayer } from "./locations.js";
import { isOwnedGlobalEntry } from "./prompt.js";
import { MAIN_SESSION_AUTHOR, type MemoryChange, openMemoryLayer } from "./store.js";

export const MEMORY_SAVE_TOOL = "memory_save";

const sourceKindSchema = Type.Union(MEMORY_SOURCE_KINDS.map((kind) => Type.Literal(kind)));

const params = Type.Object({
	action: Type.Optional(
		Type.Union(
			[
				Type.Literal("save"),
				Type.Literal("read"),
				Type.Literal("by_source"),
				Type.Literal("forget"),
				Type.Literal("undo"),
				Type.Literal("list"),
			],
			{
				description:
					'Default "save". "read"/"forget" take `file`; "by_source" takes `sourceRef` (and optional `sourceKind`); "undo" takes `revision`; "list" pages active entry summaries (optional `type`, `host`, `cursor`, `limit`) so you can recall entries the prompt shows only as an index.',
			},
		),
	),
	target: Type.Optional(
		Type.Union([Type.Literal("durable"), Type.Literal("workbench")], {
			description:
				'"durable" (default) = long-term memory; "workbench" = a note for this session\'s task only (name + body).',
		}),
	),
	type: Type.Optional(
		Type.Union(
			MEMORY_TYPES.map((type) => Type.Literal(type)),
			{
				description:
					'"user" = stable facts about the user; "feedback" = how the user wants work done; "project" = durable project constraints/decisions — state the organism/tissue/sample set or experimental condition it applies to so parameters are never generalized to other conditions; "reference" = stable external/environment pointers (set `host` when a path or env only exists on one machine).',
			},
		),
	),
	name: Type.Optional(Type.String({ maxLength: 80, description: "Short title." })),
	description: Type.Optional(Type.String({ maxLength: 200, description: "One-line summary for the index." })),
	body: Type.Optional(
		Type.String({ maxLength: 2000, description: "The preference or fact, stated plainly." }),
	),
	claim: Type.Optional(
		Type.Union([Type.Literal("fact"), Type.Literal("judgment")], {
			description: '"fact" = checked; "judgment" = your conclusion. Default "judgment".',
		}),
	),
	layer: Type.Optional(
		Type.Union([Type.Literal("project"), Type.Literal("global")], {
			description: '"project" = this project; "global" = across projects. Default: project.',
		}),
	),
	file: Type.Optional(Type.String({ maxLength: 120 })),
	revision: Type.Optional(Type.Integer({ minimum: 1 })),
	sources: Type.Optional(
		Type.Array(
			Type.Object({
				kind: sourceKindSchema,
				ref: Type.String({ minLength: 1, maxLength: 500 }),
				label: Type.Optional(Type.String({ maxLength: 200 })),
			}),
			{ maxItems: 16, description: "Provenance links for this memory entry." },
		),
	),
	sourceRef: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
	sourceKind: Type.Optional(sourceKindSchema),
	host: Type.Optional(
		Type.String({
			maxLength: 64,
			description:
				'type "reference" only: the SSH host alias (as in ssh_hosts, e.g. "hpc") a path/Conda env/module applies to, so laptop, HPC and cloud paths never mix. Also filters "list".',
		}),
	),
	cursor: Type.Optional(
		Type.Integer({ minimum: 0, description: '"list": offset from a previous nextCursor.' }),
	),
	limit: Type.Optional(
		Type.Integer({ minimum: 1, maximum: 50, description: '"list": page size (default 20).' }),
	),
});
type Params = Static<typeof params>;

interface Call {
	params: Params;
	ctx: ExtensionContext;
	identity: MemoryIdentity | null;
	layer: MemoryLayer;
	open: () => ReturnType<typeof openMemoryLayer>;
}

function locationFor(pi: Pick<ExtensionAPI, "getSettings">, ctx: ExtensionContext, layer: MemoryLayer) {
	return { layer, projectPath: ctx.cwd, globalDir: readCoreSettings(pi.getSettings()).globalMemoryDir };
}

function receipt(change: MemoryChange, text: string, extra?: Record<string, unknown>) {
	return versioned({ target: "durable", ...change, ...extra }, text);
}

function saveDurable({ params: p, ctx, identity, layer, open }: Call) {
	if (!p.type || !MEMORY_TYPES.includes(p.type)) {
		throw new Error('type must be "user", "feedback", "project", or "reference"');
	}
	const name = p.name?.trim();
	const body = p.body?.trim();
	if (!name || !body) throw new Error("`name` and `body` are required");
	assertLayerAccess(identity, layer, "write");
	assertSafeMemoryWrite({
		name: p.name ?? "",
		description: p.description,
		body: p.body ?? "",
		sources: p.sources,
	});
	const claimResult = resolveMemoryClaim(p.claim, p.sources, ctx.cwd);
	const change = open().save(identity?.author ?? MAIN_SESSION_AUTHOR, {
		type: p.type,
		name,
		description: p.description,
		body,
		claim: claimResult.claim,
		sources: p.sources,
		...(p.file ? { file: p.file } : {}),
		...(p.host !== undefined ? { host: p.host } : {}),
	});
	const notes = [
		change.renamed
			? `A same-named entry is protected or belongs to someone else; saved as ${change.file}.`
			: "",
		claimResult.downgraded && claimResult.reason ? `Note: ${claimResult.reason}` : "",
	].filter(Boolean);
	const suffix = notes.length > 0 ? `\n${notes.join("\n")}` : "";
	return receipt(
		change,
		`Remembered: ${name}\n(file: ${change.file}; layer: ${layer}; undo with action "undo", revision ${change.revisionId})${suffix}`,
		claimResult.downgraded ? { claimDowngraded: true, claimDowngradeReason: claimResult.reason } : undefined,
	);
}

function readDurable({ params: p, identity, layer, open }: Call) {
	if (!p.file) throw new Error('"read" needs `file`');
	assertLayerAccess(identity, layer, "read");
	const entry = open().read(p.file);
	return versioned({ action: "read", target: "durable", layer, file: p.file, entry });
}

function bySourceDurable({ params: p, identity, layer, open }: Call) {
	const sourceRef = p.sourceRef?.trim();
	if (!sourceRef) throw new Error('"by_source" needs `sourceRef`');
	assertLayerAccess(identity, layer, "read");
	const matches = open().findBySource({ ref: sourceRef, ...(p.sourceKind ? { kind: p.sourceKind } : {}) });
	return versioned({
		action: "by_source",
		target: "durable",
		layer,
		sourceRef,
		...(p.sourceKind ? { sourceKind: p.sourceKind } : {}),
		matches,
	});
}

function listDurable({ params: p, identity, layer, open }: Call) {
	assertLayerAccess(identity, layer, "read");
	const dir = open().dir;
	const page = listMemorySummaryPage(dir, {
		...(p.type ? { type: p.type } : {}),
		...(p.host ? { host: p.host } : {}),
		cursor: p.cursor,
		limit: p.limit,
		...(layer === "global" ? { visible: (entry) => isOwnedGlobalEntry(identity, entry.author) } : {}),
	});
	const lines = page.entries.map((e) => {
		const tags = [
			e.type,
			e.host ? `host: ${escapePromptTags(e.host)}` : "",
			e.editedByUser ? "edited: user" : "",
		];
		return `- ${escapePromptTags(e.name)} (file: ${escapePromptTags(e.file)}; ${tags.filter(Boolean).join("; ")}) — ${escapePromptTags(e.description)}`;
	});
	const more = page.nextCursor === null ? "" : `\n… more: call "list" with cursor ${page.nextCursor}`;
	const text = `${page.total} active ${layer} memories${lines.length ? `:\n${lines.join("\n")}` : "."}${more}`;
	return versioned({ action: "list", target: "durable", layer, ...page }, text);
}

async function run(pi: Pick<ExtensionAPI, "events" | "getSettings">, call: Call) {
	const { params: p, identity, layer, open } = call;
	if (p.action === "read") return readDurable(call);
	if (p.action === "list") return listDurable(call);
	if (p.action === "by_source") return bySourceDurable(call);
	if (p.action === "forget" || p.action === "undo") {
		assertLayerAccess(identity, layer, "write");
		const actor = identity?.author ?? MAIN_SESSION_AUTHOR;
		if (p.action === "forget" && !p.file) throw new Error('"forget" needs `file`');
		if (p.action === "undo" && !p.revision) throw new Error('"undo" needs `revision`');
		const change =
			p.action === "forget" ? open().forget(actor, p.file ?? "") : open().undo(actor, p.revision ?? 0);
		if (!change)
			return versioned({ action: "forget", target: "durable", layer, file: p.file, removed: false });
		announceChange(pi.events, change, {
			sessionId: call.ctx.sessionManager.getSessionId(),
			projectPath: call.ctx.cwd,
		});
		const what =
			p.action === "forget" ? `Forgot ${change.file}` : `Undid revision ${p.revision} of ${change.file}`;
		return receipt(change, `${what} (revision ${change.revisionId})`);
	}
	const result = saveDurable(call);
	announceChange(pi.events, result.details, {
		sessionId: call.ctx.sessionManager.getSessionId(),
		projectPath: call.ctx.cwd,
	});
	return result;
}

function saveWorkbench(pi: Pick<ExtensionAPI, "appendEntry">, p: Params, ctx: ExtensionContext) {
	if (p.action && p.action !== "save") throw new Error('target "workbench" only supports "save"');
	const next = addWorkbenchMemory(readWorkbench(ctx.sessionManager.getBranch()), p.name ?? "", p.body ?? "");
	pi.appendEntry(WORKBENCH_ENTRY, next);
	return versioned({ action: "save", target: "workbench", memory: next.memory.at(-1) });
}

/**
 * The read-only entry writes only for a session the harness vouches for: with no
 * `pi-core:memory.context` answer (plain Pi), every write — save, forget, undo and the workbench
 * note — is refused and only "read" stays open. With an answer, `access` decides per layer.
 */
function assertIdentityForWrite(identity: MemoryIdentity | null, p: Params) {
	if (
		identity ||
		((p.action === "read" || p.action === "by_source" || p.action === "list") && p.target !== "workbench")
	)
		return;
	throw new Error(
		"memory_save from the read-only pi-core entry writes only for a session with a harness identity (pi-core:memory.context); without one it can only read.",
	);
}

const UNTRUSTED_MEMORY_GUIDANCE =
	"This workspace is not trusted yet. Trust this workspace in your host UI to enable durable memory and project ledger access.";

function untrustedMemoryReadResult(p: Params) {
	const action = p.action ?? "list";
	const layer: MemoryLayer = p.layer ?? "project";
	const extra =
		action === "list"
			? { entries: [], total: 0, nextCursor: null }
			: action === "by_source"
				? { sourceRef: p.sourceRef?.trim() ?? "", matches: [] }
				: { file: p.file ?? "", entry: null };
	return versioned(
		{
			action,
			target: "durable",
			layer,
			untrustedWorkspace: true,
			code: "WORKSPACE_UNTRUSTED",
			guidance: UNTRUSTED_MEMORY_GUIDANCE,
			...extra,
		},
		`Workspace is untrusted: cannot ${action} durable memory. ${UNTRUSTED_MEMORY_GUIDANCE}`,
	);
}

/**
 * Long-term memory in two layers (project, global) plus the session Workbench note (0.x
 * `workbench_memory_save`). The author is the session identity from `pi-core:memory.context`,
 * never a parameter; without one, only entries without an author can be changed.
 */
export function makeMemorySaveTool(
	pi: Pick<ExtensionAPI, "events" | "getSettings" | "appendEntry">,
	{ writesNeedIdentity = false }: { writesNeedIdentity?: boolean } = {},
): ToolDefinition<typeof params> {
	return {
		name: MEMORY_SAVE_TOOL,
		label: "Memory",
		description:
			"Remember a lasting user fact (user), workflow preference (feedback), project decision/constraint (project), or stable pointer (reference) when the user states one or asks you to remember. Never store credentials, secrets, transient task state, or unverified tool output/errors as durable facts. You can change only entries you wrote. Trusted projects only.",
		parameters: params,
		...toolMeta(false),
		execute: async (_id, p, _signal, _update, ctx) => {
			if (!ctx.isProjectTrusted()) {
				const isReadAction =
					p.target !== "workbench" &&
					(p.action === "read" || p.action === "list" || p.action === "by_source");
				if (isReadAction) return untrustedMemoryReadResult(p);
				throw new Error(`memory_save is only available in trusted projects. ${UNTRUSTED_MEMORY_GUIDANCE}`);
			}
			const asked = writesNeedIdentity || p.target !== "workbench";
			const identity = asked
				? await requestMemoryIdentity(pi.events, {
						sessionId: ctx.sessionManager.getSessionId(),
						cwd: ctx.cwd,
					})
				: null;
			if (writesNeedIdentity) assertIdentityForWrite(identity, p);
			if (p.target === "workbench") return saveWorkbench(pi, p, ctx);
			const layer: MemoryLayer = p.layer ?? identity?.defaultLayer ?? "project";
			const migrate = Boolean(identity) || !writesNeedIdentity;
			const open = () => openMemoryLayer(locationFor(pi, ctx, layer), { migrate });
			return run(pi, { params: p, ctx, identity, layer, open });
		},
	};
}
