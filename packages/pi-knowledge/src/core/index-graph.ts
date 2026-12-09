import type { VaultCategoryRegistry } from "./category-registry.js";
import { parseFrontmatter } from "./ingest-frontmatter.js";
import { noteCategory } from "./note-category.js";
import type { StoredNote } from "./note-write-runtime.js";
import { createSemanticModel, type SemanticEdgeInput, type SemanticView } from "./semantic-model.js";

export type GraphNoteRow = Pick<StoredNote, "path" | "title" | "kind" | "scope" | "body">;
export interface LinkRow {
	source: string;
	target: string;
}
export interface KnowledgeGraphRequest {
	/** undefined keeps the 0.2 whole-Vault view; null or "" means shared notes only. */
	project: string | null | undefined;
	limit: number;
	view: SemanticView;
	mergeMirrors: boolean;
	revision: number;
	registry?: VaultCategoryRegistry;
}
export interface KnowledgeGraphReaders {
	readNotes(): GraphNoteRow[];
	readLinks(): LinkRow[];
	resolve(target: string, project?: string | null): string | null;
}
export type KnowledgeGraph = ReturnType<typeof buildKnowledgeGraph>;

export function noteIdentity(body: unknown) {
	if (typeof body !== "string") return null;
	const match = body.match(/^(?:---[\s\S]*?\n)?(?:doi|DOI|pmid|PMID|arxiv|ArXiv)\s*:\s*([^\s#]+)\s*$/m);
	if (!match?.[1]) return null;
	const field = match[0].split(":", 1)[0]?.toLowerCase();
	return `${field}:${match[1].replaceAll(/[<>"']/g, "").trim()}`;
}

type GraphEdge = SemanticEdgeInput & { target: string };

/** The visible notes, their resolved link edges and each note's degree. */
function visibleGraph(
	{ readNotes, readLinks, resolve }: KnowledgeGraphReaders,
	project: string | null | undefined,
) {
	const allNotes = new Map(
		readNotes()
			.filter((row) => project === undefined || row.scope === "shared" || row.scope === project)
			.map((row) => [row.path, row]),
	);
	const notes = new Map([...allNotes].filter(([, row]) => row.kind === "note" || row.kind === "wiki"));
	const rawEdges: GraphEdge[] = [];
	for (const { source, target } of readLinks()) {
		if (!notes.has(source)) continue;
		const resolved = resolve(target, project);
		if (!resolved || resolved === source || !notes.has(resolved)) continue;
		rawEdges.push({ source, target: resolved, type: "link" });
	}
	const degree = new Map<string, number>();
	for (const edge of rawEdges) {
		degree.set(edge.source, (degree.get(edge.source) || 0) + 1);
		degree.set(edge.target, (degree.get(edge.target) || 0) + 1);
	}
	return { allNotes, notes, rawEdges, degree };
}

/** The legacy undirected projection: deduplicated edges and the top-degree notes. */
function legacyProjection(notePaths: Iterable<string>, rawEdges: GraphEdge[], limit: number) {
	const legacyEdges = new Map<string, [string, string]>();
	for (const edge of rawEdges) {
		const key =
			edge.source < edge.target ? `${edge.source}\u0000${edge.target}` : `${edge.target}\u0000${edge.source}`;
		legacyEdges.set(key, [edge.source, edge.target]);
	}
	const legacyDegree = new Map<string, number>();
	for (const [source, target] of legacyEdges.values()) {
		legacyDegree.set(source, (legacyDegree.get(source) || 0) + 1);
		legacyDegree.set(target, (legacyDegree.get(target) || 0) + 1);
	}
	const legacyChosen = [...notePaths]
		.sort((a, b) => (legacyDegree.get(b) || 0) - (legacyDegree.get(a) || 0) || a.localeCompare(b))
		.slice(0, limit);
	return { legacyEdges, legacyDegree, legacyChosen };
}

// Build the semantic projection from the visible high-degree set and its
// immediate neighbours. The old implementation materialised every Vault
// note and edge before slicing, making a large Vault pay the full semantic
// model/layout cost for data that could never be shown. Keep a bounded,
// deterministic neighbourhood so shared evidence and local context survive
// without allowing graph work to grow with the whole Vault.
function semanticNeighbourhood(
	legacyChosen: string[],
	rawEdges: GraphEdge[],
	degree: Map<string, number>,
	semanticCandidateLimit: number,
) {
	const neighbours = new Map(legacyChosen.map((path): [string, string[]] => [path, []]));
	for (const edge of rawEdges) {
		if (neighbours.has(edge.source)) neighbours.get(edge.source)?.push(edge.target);
		if (neighbours.has(edge.target)) neighbours.get(edge.target)?.push(edge.source);
	}
	for (const paths of neighbours.values())
		paths.sort((a, b) => (degree.get(b) || 0) - (degree.get(a) || 0) || a.localeCompare(b));
	const semanticCandidatePaths = new Set(legacyChosen);
	for (let offset = 0; semanticCandidatePaths.size < semanticCandidateLimit; offset++) {
		let added = false;
		for (const path of legacyChosen) {
			const neighbour = neighbours.get(path)?.[offset];
			if (!neighbour || semanticCandidatePaths.size >= semanticCandidateLimit) continue;
			const previousSize = semanticCandidatePaths.size;
			semanticCandidatePaths.add(neighbour);
			added ||= semanticCandidatePaths.size !== previousSize;
		}
		if (!added) break;
	}
	return semanticCandidatePaths;
}

/** How many notes repeat a bibliographic identity already seen. */
function duplicateTotal(notes: Iterable<GraphNoteRow>, mergeMirrors: boolean) {
	const duplicateCounts = new Map<string, number>();
	if (mergeMirrors) {
		for (const row of notes) {
			const identity = noteIdentity(row.body);
			if (identity) duplicateCounts.set(identity, (duplicateCounts.get(identity) || 0) + 1);
		}
	}
	return [...duplicateCounts.values()].reduce((sum, count) => sum + Math.max(0, count - 1), 0);
}

const SEMANTIC_FINE_TYPES = new Set([
	"question",
	"concept",
	"claim",
	"decision",
	"evidence",
	"entity",
	"memory",
]);

function semanticNodeInput(row: GraphNoteRow, degree: Map<string, number>, registry?: VaultCategoryRegistry) {
	return {
		path: row.path,
		title: row.title,
		kind: row.kind,
		scope: row.scope,
		degree: degree.get(row.path) || 0,
		identity: noteIdentity(row.body),
		contentType: (() => {
			const data = parseFrontmatter(row.body).data;
			if (typeof data?.category === "string" && data.category.trim()) return noteCategory(row, registry);
			const rawType = typeof data?.type === "string" ? data.type.trim().toLowerCase() : "";
			if (rawType && SEMANTIC_FINE_TYPES.has(rawType)) return rawType;
			const resolved = noteCategory(row, registry);
			return resolved !== "other" ? resolved : rawType || null;
		})(),
	};
}

function legacyNode(
	path: string,
	row: GraphNoteRow | undefined,
	legacyDegree: Map<string, number>,
	registry?: VaultCategoryRegistry,
) {
	if (!row) throw new Error(`Graph note vanished: ${path}`);
	return {
		path,
		title: row.title,
		kind: row.kind,
		category: noteCategory(row, registry),
		degree: legacyDegree.get(path) || 0,
	};
}

/** 知识网络：保留旧 nodes/edges，并在可选字段中返回语义投影。 */
export function buildKnowledgeGraph(
	readers: KnowledgeGraphReaders,
	{ project, limit, view, mergeMirrors, revision, registry }: KnowledgeGraphRequest,
) {
	const { allNotes, notes, rawEdges, degree } = visibleGraph(readers, project);
	const { legacyEdges, legacyDegree, legacyChosen } = legacyProjection(notes.keys(), rawEdges, limit);
	const legacyKeep = new Set(legacyChosen);
	const semanticCandidateLimit = Math.min(1600, Math.max(limit, limit * 4));
	const semanticCandidatePaths = semanticNeighbourhood(
		legacyChosen,
		rawEdges,
		degree,
		semanticCandidateLimit,
	);
	const semanticCandidateNodes = [...semanticCandidatePaths]
		.map((path) => allNotes.get(path))
		.filter((row) => row !== undefined);
	const semanticCandidateEdges = rawEdges.filter(
		(edge) => semanticCandidatePaths.has(edge.source) && semanticCandidatePaths.has(edge.target),
	);
	const totalDuplicateCount = duplicateTotal(notes.values(), mergeMirrors);
	const model = createSemanticModel(
		{
			nodes: semanticCandidateNodes.map((row) => semanticNodeInput(row, degree, registry)),
			edges: semanticCandidateEdges,
		},
		{ view, mergeMirrors },
	);
	const chosen = [...model.nodes]
		.sort((a, b) => b.degree - a.degree || a.path.localeCompare(b.path))
		.slice(0, limit);
	const keep = new Set(chosen.map((node) => node.path));
	const links = model.edges.filter(({ source, target }) => keep.has(source) && keep.has(target));
	const relations = (model.relations || []).filter(
		({ source, target }) => keep.has(source) && keep.has(target),
	);
	return {
		nodes: legacyChosen.map((path) => legacyNode(path, notes.get(path), legacyDegree, registry)),
		edges: [...legacyEdges.values()]
			.filter(([source, target]) => legacyKeep.has(source) && legacyKeep.has(target))
			.map(([source, target]) => ({ source, target })),
		totalNotes: notes.size,
		revision,
		semantic: {
			nodes: chosen.map((node) => ({ ...node })),
			edges: links,
			totalNotes: notes.size,
			view,
			mergeMirrors,
			relations,
			duplicates: (model.duplicates || []).filter(
				({ canonical, duplicate }) => keep.has(canonical) || keep.has(duplicate),
			),
			communities: Object.fromEntries(
				Object.entries(model.communities || {}).filter(([path]) => keep.has(path)),
			),
			layout: Object.fromEntries(Object.entries(model.layout || {}).filter(([path]) => keep.has(path))),
			health: {
				isolated: chosen.filter((node) => node.degree === 0).length,
				duplicates: totalDuplicateCount,
				infrastructure: chosen.filter((node) => node.isInfrastructure).length,
				truncated: semanticCandidatePaths.size < notes.size,
				candidateNodes: semanticCandidatePaths.size,
				candidateLimit: semanticCandidateLimit,
			},
		},
	};
}
