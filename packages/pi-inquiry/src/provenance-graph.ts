import { lstat, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";

export const PROVENANCE_GRAPH_REL_PATH = ".pi/drone/inquiry/provenance-graph.jsonl";
export const MAX_PROVENANCE_GRAPH_BYTES = 8 * 1024 * 1024;
export const MAX_PROVENANCE_GRAPH_RECORDS = 10_000;
export const PROVENANCE_RELATIONS = [
	"motivates",
	"tests",
	"supports",
	"contradicts",
	"derived_from",
] as const;
export type ProvenanceRelation = (typeof PROVENANCE_RELATIONS)[number];

export interface LiteratureProvenanceNode {
	readonly kind: "literature";
	readonly id: string;
	readonly doi?: string;
	readonly pmid?: string;
	readonly passageQuote?: string;
	readonly section?: string;
}

export interface HypothesisProvenanceNode {
	readonly kind: "hypothesis";
	readonly id: string;
	readonly inquiryId?: string;
	readonly hypothesisId: string;
	readonly planSha256?: string;
	readonly statement?: string;
}

export interface CapsuleProvenanceNode {
	readonly kind: "capsule";
	readonly id: string;
	readonly runId: string;
	readonly capsuleId?: string;
	readonly manifestSha256?: string;
	readonly scriptPath?: string;
	readonly tableRowPointer?: string;
}

export interface ClaimProvenanceNode {
	readonly kind: "claim";
	readonly id: string;
	readonly claimId: string;
	readonly manuscriptLocation: string;
	readonly reportedStatistic: string;
	readonly summary?: string;
}

export type ProvenanceNode =
	| LiteratureProvenanceNode
	| HypothesisProvenanceNode
	| CapsuleProvenanceNode
	| ClaimProvenanceNode;

export interface ProvenanceEdge {
	readonly from: string;
	readonly to: string;
	readonly relation: ProvenanceRelation;
	readonly recordedAt: string;
}

export interface ProvenanceGraphSnapshot {
	readonly nodes: readonly ProvenanceNode[];
	readonly edges: readonly ProvenanceEdge[];
}

export interface ProvenanceTraceResult {
	readonly direction: "backward" | "forward";
	readonly seedNodeIds: readonly string[];
	readonly literature: readonly LiteratureProvenanceNode[];
	readonly hypotheses: readonly HypothesisProvenanceNode[];
	readonly capsules: readonly CapsuleProvenanceNode[];
	readonly claims: readonly ClaimProvenanceNode[];
	readonly edges: readonly ProvenanceEdge[];
}

const RELATION_SET = new Set<string>(PROVENANCE_RELATIONS);

function req(value: unknown, label: string, maxLength = 256): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required`);
	const trimmed = value.trim();
	if (trimmed.length > maxLength) throw new Error(`${label} exceeds ${maxLength} characters`);
	return trimmed;
}

function opt(value: unknown, label: string, maxLength = 2000): string | undefined {
	if (value === undefined || value === null || value === "") return undefined;
	return req(value, label, maxLength);
}

/** Validate and normalize one of the four unified provenance graph node kinds. */
export function normalizeProvenanceNode(raw: unknown): ProvenanceNode {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Provenance node must be an object");
	const input = raw as Record<string, unknown>;
	const kind = req(input.kind, "node.kind", 32);
	if (kind === "literature") {
		const doi = opt(input.doi, "literature.doi", 256);
		const pmid = opt(input.pmid, "literature.pmid", 64);
		if (!doi && !pmid) throw new Error("literature node requires doi or pmid");
		const id = opt(input.id, "node.id", 256) ?? `lit:${doi ?? pmid}`;
		const passageQuote = opt(input.passageQuote, "literature.passageQuote", 2000);
		const section = opt(input.section, "literature.section", 256);
		return {
			kind: "literature",
			id,
			...(doi ? { doi } : {}),
			...(pmid ? { pmid } : {}),
			...(passageQuote ? { passageQuote } : {}),
			...(section ? { section } : {}),
		};
	}
	if (kind === "hypothesis") {
		const hypothesisId = req(input.hypothesisId, "hypothesis.hypothesisId", 128);
		const id = opt(input.id, "node.id", 256) ?? `hyp:${hypothesisId}`;
		const inquiryId = opt(input.inquiryId, "hypothesis.inquiryId", 128);
		const planSha256 = opt(input.planSha256, "hypothesis.planSha256", 64);
		const statement = opt(input.statement, "hypothesis.statement", 1000);
		return {
			kind: "hypothesis",
			id,
			hypothesisId,
			...(inquiryId ? { inquiryId } : {}),
			...(planSha256 ? { planSha256: planSha256.toLowerCase() } : {}),
			...(statement ? { statement } : {}),
		};
	}
	if (kind === "capsule") {
		const runId = req(input.runId, "capsule.runId", 128);
		const capsuleId = opt(input.capsuleId, "capsule.capsuleId", 128);
		const id = opt(input.id, "node.id", 256) ?? `cap:${capsuleId ?? runId}`;
		const manifestSha256 = opt(input.manifestSha256, "capsule.manifestSha256", 64);
		const scriptPath = opt(input.scriptPath, "capsule.scriptPath", 512);
		const tableRowPointer = opt(input.tableRowPointer, "capsule.tableRowPointer", 512);
		return {
			kind: "capsule",
			id,
			runId,
			...(capsuleId ? { capsuleId } : {}),
			...(manifestSha256 ? { manifestSha256: manifestSha256.toLowerCase() } : {}),
			...(scriptPath ? { scriptPath } : {}),
			...(tableRowPointer ? { tableRowPointer } : {}),
		};
	}
	if (kind === "claim") {
		const claimId = req(input.claimId, "claim.claimId", 128);
		const id = opt(input.id, "node.id", 256) ?? `claim:${claimId}`;
		const manuscriptLocation = req(input.manuscriptLocation, "claim.manuscriptLocation", 256);
		const reportedStatistic = req(input.reportedStatistic, "claim.reportedStatistic", 512);
		const summary = opt(input.summary, "claim.summary", 1000);
		return {
			kind: "claim",
			id,
			claimId,
			manuscriptLocation,
			reportedStatistic,
			...(summary ? { summary } : {}),
		};
	}
	throw new Error(`Unsupported provenance node kind: ${kind}`);
}

export function normalizeProvenanceEdge(raw: unknown, now = new Date().toISOString()): ProvenanceEdge {
	if (!raw || typeof raw !== "object" || Array.isArray(raw))
		throw new Error("Provenance edge must be an object");
	const input = raw as Record<string, unknown>;
	const from = req(input.from, "edge.from", 256);
	const to = req(input.to, "edge.to", 256);
	const relation = req(input.relation, "edge.relation", 32);
	if (!RELATION_SET.has(relation))
		throw new Error(`edge.relation must be one of: ${PROVENANCE_RELATIONS.join(", ")}`);
	const recordedAt = opt(input.recordedAt, "edge.recordedAt", 64) ?? now;
	return { from, to, relation: relation as ProvenanceRelation, recordedAt };
}

export function resolveProvenanceGraphPath(cwd: string): string {
	return join(cwd, PROVENANCE_GRAPH_REL_PATH);
}

async function resolveSafeGraphReadPath(cwd: string, relPath: string): Promise<string | null> {
	const trustedCwd = await realpath(cwd);
	const segments = relPath.split("/").filter(Boolean);
	let cursor = trustedCwd;
	for (let i = 0; i < segments.length; i += 1) {
		cursor = join(cursor, segments[i] as string);
		let info: Awaited<ReturnType<typeof lstat>>;
		try {
			info = await lstat(cursor);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
			throw error;
		}
		if (info.isSymbolicLink())
			throw new Error(`Refusing to read symlink in provenance graph path: ${cursor}`);
		const isLeaf = i === segments.length - 1;
		if (isLeaf) {
			if (!info.isFile()) throw new Error(`Provenance graph path must be a regular file: ${cursor}`);
			if (info.size > MAX_PROVENANCE_GRAPH_BYTES)
				throw new Error(`Provenance graph exceeds maximum size (${MAX_PROVENANCE_GRAPH_BYTES} bytes)`);
		} else if (!info.isDirectory()) {
			throw new Error(`Provenance graph parent must be a directory: ${cursor}`);
		}
	}
	const realTarget = await realpath(cursor);
	const rel = relative(trustedCwd, realTarget);
	if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error("Provenance graph path escapes trusted workspace");
	}
	return realTarget;
}

/** Read-only loader for the workspace provenance graph JSONL. Never creates directories or files. */
export async function readProvenanceGraph(cwd: string): Promise<ProvenanceGraphSnapshot> {
	const safePath = await resolveSafeGraphReadPath(cwd, PROVENANCE_GRAPH_REL_PATH);
	if (!safePath) return { nodes: [], edges: [] };
	const raw = await readFile(safePath, "utf8");
	if (Buffer.byteLength(raw, "utf8") > MAX_PROVENANCE_GRAPH_BYTES) {
		throw new Error(`Provenance graph exceeds maximum size (${MAX_PROVENANCE_GRAPH_BYTES} bytes)`);
	}
	const nodeMap = new Map<string, ProvenanceNode>();
	const edgeMap = new Map<string, ProvenanceEdge>();
	let recordCount = 0;
	for (const line of raw.split(/\r?\n/u)) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		recordCount += 1;
		if (recordCount > MAX_PROVENANCE_GRAPH_RECORDS) {
			throw new Error(`Provenance graph exceeds maximum record limit (${MAX_PROVENANCE_GRAPH_RECORDS})`);
		}
		const parsed = JSON.parse(trimmed) as { readonly recordType?: string; readonly value?: unknown };
		if (parsed.recordType === "node") {
			const node = normalizeProvenanceNode(parsed.value);
			nodeMap.set(node.id, node);
		} else if (parsed.recordType === "edge") {
			const edge = normalizeProvenanceEdge(parsed.value);
			edgeMap.set(`${edge.from}->${edge.to}:${edge.relation}`, edge);
		}
	}
	return { nodes: [...nodeMap.values()], edges: [...edgeMap.values()] };
}

function collectTrace(
	graph: ProvenanceGraphSnapshot,
	seedNodeIds: readonly string[],
	direction: "backward" | "forward",
): ProvenanceTraceResult {
	const byId = new Map(graph.nodes.map((node) => [node.id, node]));
	const visited = new Set<string>(seedNodeIds.filter((id) => byId.has(id)));
	const queue = [...visited];
	const traversedEdges: ProvenanceEdge[] = [];
	const seenEdgeKeys = new Set<string>();
	while (queue.length > 0) {
		const current = queue.shift() as string;
		for (const edge of graph.edges) {
			const matches = direction === "backward" ? edge.to === current : edge.from === current;
			if (!matches) continue;
			const key = `${edge.from}->${edge.to}:${edge.relation}`;
			if (!seenEdgeKeys.has(key)) {
				seenEdgeKeys.add(key);
				traversedEdges.push(edge);
			}
			const next = direction === "backward" ? edge.from : edge.to;
			if (!visited.has(next) && byId.has(next)) {
				visited.add(next);
				queue.push(next);
			}
		}
	}
	const visitedNodes = [...visited]
		.map((id) => byId.get(id))
		.filter((node): node is ProvenanceNode => Boolean(node));
	return {
		direction,
		seedNodeIds: [...seedNodeIds],
		literature: visitedNodes.filter((n): n is LiteratureProvenanceNode => n.kind === "literature"),
		hypotheses: visitedNodes.filter((n): n is HypothesisProvenanceNode => n.kind === "hypothesis"),
		capsules: visitedNodes.filter((n): n is CapsuleProvenanceNode => n.kind === "capsule"),
		claims: visitedNodes.filter((n): n is ClaimProvenanceNode => n.kind === "claim"),
		edges: traversedEdges,
	};
}

/** Trace backward from a manuscript claimId or reported statistic to capsules, hypotheses, and literature. */
export function traceBackwardFromClaim(
	graph: ProvenanceGraphSnapshot,
	query: { readonly claimId?: string; readonly reportedStatistic?: string; readonly nodeId?: string },
): ProvenanceTraceResult {
	const seeds = graph.nodes
		.filter((node) => {
			if (query.nodeId && node.id === query.nodeId) return true;
			if (node.kind !== "claim") return false;
			if (query.claimId && node.claimId === query.claimId) return true;
			if (
				query.reportedStatistic &&
				node.reportedStatistic.toLowerCase().includes(query.reportedStatistic.toLowerCase())
			)
				return true;
			return false;
		})
		.map((node) => node.id);
	return collectTrace(graph, seeds, "backward");
}

/** Trace forward from a literature DOI/PMID or hypothesis/inquiry ID to all derived capsules and claims. */
export function traceForwardFromSource(
	graph: ProvenanceGraphSnapshot,
	query: {
		readonly doi?: string;
		readonly pmid?: string;
		readonly hypothesisId?: string;
		readonly inquiryId?: string;
		readonly nodeId?: string;
	},
): ProvenanceTraceResult {
	const seeds = graph.nodes
		.filter((node) => {
			if (query.nodeId && node.id === query.nodeId) return true;
			if (node.kind === "literature") {
				if (query.doi && node.doi?.toLowerCase() === query.doi.toLowerCase()) return true;
				if (query.pmid && node.pmid === query.pmid) return true;
			}
			if (node.kind === "hypothesis") {
				if (query.hypothesisId && node.hypothesisId === query.hypothesisId) return true;
				if (query.inquiryId && node.inquiryId === query.inquiryId) return true;
			}
			return false;
		})
		.map((node) => node.id);
	return collectTrace(graph, seeds, "forward");
}
