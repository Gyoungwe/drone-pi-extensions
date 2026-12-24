import { stripControlAndInvisible } from "@gyoungwe/node-runtime/text-safety";
import type { PlanDbBackendKind } from "./plan-db.js";
import { parseArtifactDigests, parseNonEmptyStrings } from "./store-projection-types.js";
import {
	asNum,
	asStr,
	hasOwnDangerousKey,
	isMarkedIsolated,
	normKey,
	parsePayloadJson,
	type Rec,
} from "./store-readonly-io.js";
import {
	type ResearchSwarmBoardPostKind,
	type ResearchSwarmBoardPostRecord,
	SWARM_BOARD_POST_KINDS,
} from "./swarm-board-schema.js";

const VALID_POST_KINDS = new Set<ResearchSwarmBoardPostKind>(SWARM_BOARD_POST_KINDS);

interface MergedPostRow {
	readonly post: ResearchSwarmBoardPostRecord | null;
	readonly forceRedact: boolean;
}

function inspectPostTickets(
	row: Rec,
	payload: Rec | null,
	storageBackend: PlanDbBackendKind,
): { readonly ticketId?: string; readonly invalid: boolean } {
	const sources: ReadonlyArray<readonly [Rec | null, string, boolean]> = [
		[row, "ticket_id", storageBackend === "sqlite"],
		[row, "ticketId", false],
		[payload, "ticketId", false],
		[payload, "ticket_id", false],
	];
	const candidates: string[] = [];
	let invalid = false;
	let colNull = false;
	for (const [obj, key, allowNull] of sources) {
		if (!obj || !Object.hasOwn(obj, key) || obj[key] === undefined) continue;
		const val = obj[key];
		if (val === null) {
			if (allowNull) colNull = true;
			else invalid = true;
			continue;
		}
		if (typeof val !== "string") {
			invalid = true;
			continue;
		}
		const clean = stripControlAndInvisible(val).trim();
		if (!clean) invalid = true;
		else candidates.push(clean);
	}
	if (new Set(candidates).size > 1 || (colNull && candidates.length > 0)) invalid = true;
	return { ...(candidates[0] ? { ticketId: candidates[0] } : {}), invalid };
}

function inspectPostAuthors(
	row: Rec,
	payload: Rec | null,
): { readonly authorId?: string; readonly invalid: boolean } {
	const sources: ReadonlyArray<readonly [Rec | null, string]> = [
		[row, "author_id"],
		[row, "authorId"],
		[payload, "authorId"],
		[payload, "author_id"],
	];
	const authors: string[] = [];
	let invalid = false;
	for (const [obj, key] of sources) {
		if (!obj || !Object.hasOwn(obj, key) || obj[key] === undefined) continue;
		const val = obj[key];
		if (typeof val !== "string") {
			invalid = true;
			continue;
		}
		const clean = stripControlAndInvisible(val).trim();
		if (!clean || clean !== val.trim()) invalid = true;
		if (clean) authors.push(clean);
	}
	if (new Set(authors.map(normKey)).size > 1) invalid = true;
	return { ...(authors[0] ? { authorId: authors[0] } : {}), invalid };
}

function mergePostRow(row: Rec, planId: string, storageBackend: PlanDbBackendKind): MergedPostRow | null {
	const payload = parsePayloadJson(row.payload_json);
	const authorCheck = inspectPostAuthors(row, payload);
	const hasProto = hasOwnDangerousKey(row) || hasOwnDangerousKey(payload);
	if (!authorCheck.authorId) {
		return authorCheck.invalid || hasProto ? { forceRedact: true, post: null } : null;
	}
	const rawKind = asStr(row.kind) ?? asStr(payload?.kind) ?? asStr(row.kind);
	const kind: ResearchSwarmBoardPostKind = VALID_POST_KINDS.has(rawKind as ResearchSwarmBoardPostKind)
		? (rawKind as ResearchSwarmBoardPostKind)
		: "progress";
	const isolated = isMarkedIsolated(row) || isMarkedIsolated(payload);
	const ticketCheck = inspectPostTickets(row, payload, storageBackend);
	const forceRedact = hasProto || authorCheck.invalid || ticketCheck.invalid;
	const targetIds = parseNonEmptyStrings(payload?.targetIds ?? row.targetIds ?? row.target_ids);
	const artifacts = parseArtifactDigests(payload?.artifacts ?? row.artifacts);
	const authorName = asStr(row.author_name ?? payload?.authorName ?? row.authorName);
	const text =
		typeof row.text === "string" ? row.text : typeof payload?.text === "string" ? payload.text : "";
	return {
		forceRedact,
		post: {
			seq: Math.max(0, Math.floor(asNum(row.seq ?? payload?.seq, 0))),
			planId,
			authorId: authorCheck.authorId,
			...(authorName ? { authorName } : {}),
			targetIds,
			kind,
			...(ticketCheck.ticketId ? { ticketId: ticketCheck.ticketId } : {}),
			text: stripControlAndInvisible(text).trim(),
			...(artifacts.length > 0 ? { artifacts } : {}),
			...(isolated ? { isolated: true } : {}),
			createdAt: asStr(row.created_at ?? payload?.createdAt ?? row.createdAt) ?? new Date(0).toISOString(),
		},
	};
}

export function filterBoardPosts(
	rawPosts: readonly Rec[],
	planId: string,
	storageBackend: PlanDbBackendKind,
	isolatedAuthorKeys: ReadonlySet<string>,
	authorizedViewerId?: string,
): { readonly posts: ResearchSwarmBoardPostRecord[]; readonly forceRedactedCount: number } {
	const viewerKey = authorizedViewerId ? normKey(authorizedViewerId) : "";
	let forceRedactedCount = 0;
	const posts: ResearchSwarmBoardPostRecord[] = [];
	for (const r of rawPosts) {
		const merged = mergePostRow(r, planId, storageBackend);
		if (!merged) continue;
		if (merged.forceRedact || !merged.post) {
			forceRedactedCount += 1;
			continue;
		}
		const authorKey = normKey(merged.post.authorId);
		if (!merged.post.ticketId && isolatedAuthorKeys.has(authorKey) && authorKey !== viewerKey) {
			forceRedactedCount += 1;
			continue;
		}
		posts.push(merged.post);
	}
	return { posts, forceRedactedCount };
}
