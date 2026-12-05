import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import { resolveTrustedDir, resolveTrustedPath } from "@gyoungwe/node-runtime/path-safety";
import {
	EXPERIMENT_LEDGER_REL_PATH,
	type ExperimentLedgerEntry,
	MAX_LEDGER_BYTES,
	MAX_LEDGER_ENTRIES,
	normalizeExperimentLedgerEntry,
	readExperimentLedger,
} from "./experiment-ledger.js";
import {
	MAX_PROVENANCE_GRAPH_BYTES,
	MAX_PROVENANCE_GRAPH_RECORDS,
	normalizeProvenanceEdge,
	normalizeProvenanceNode,
	PROVENANCE_GRAPH_REL_PATH,
	type ProvenanceEdge,
	type ProvenanceGraphSnapshot,
	type ProvenanceNode,
	readProvenanceGraph,
} from "./provenance-graph.js";

async function resolveTrustedTarget(cwd: string, relPath: string): Promise<string> {
	const trustedCwd = await realpath(cwd);
	let cursor = trustedCwd;
	for (const seg of relPath.split("/").filter(Boolean)) {
		cursor = join(cursor, seg);
		try {
			if ((await lstat(cursor)).isSymbolicLink()) {
				throw new Error(`Refusing to write through symlink in inquiry storage path: ${cursor}`);
			}
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			break;
		}
	}
	const target = await resolveTrustedPath(trustedCwd, relPath, "storagePath", "trusted workspace");
	await mkdir(dirname(target), { recursive: true });
	await resolveTrustedDir(trustedCwd, dirname(target), "storagePath", "trusted workspace");
	return target;
}

/** Atomically append a hypothesis-experiment attempt to the workspace ledger and verify by read-back. */
export async function recordExperimentAttempt(
	cwd: string,
	rawEntry: unknown,
): Promise<{ readonly entry: ExperimentLedgerEntry; readonly totalAttempts: number; readonly path: string }> {
	const entry = normalizeExperimentLedgerEntry(rawEntry);
	const target = await resolveTrustedTarget(cwd, EXPERIMENT_LEDGER_REL_PATH);
	const existing = await readExperimentLedger(cwd);
	const next = [...existing, entry];
	if (next.length > MAX_LEDGER_ENTRIES) {
		throw new Error(`Experiment ledger exceeds maximum record limit (${MAX_LEDGER_ENTRIES})`);
	}
	const serialized = `${next.map((item) => JSON.stringify(item)).join("\n")}\n`;
	if (Buffer.byteLength(serialized, "utf8") > MAX_LEDGER_BYTES) {
		throw new Error(`Experiment ledger exceeds maximum size (${MAX_LEDGER_BYTES} bytes)`);
	}
	await writeFileAtomic(target, serialized);
	const verified = await readExperimentLedger(cwd);
	const matched = verified.find((item) => item.attemptId === entry.attemptId);
	if (!matched) throw new Error(`Experiment ledger read-back verification failed for ${entry.attemptId}`);
	return { entry: matched, totalAttempts: verified.length, path: target };
}

/** Atomically persist provenance nodes and edges to the workspace JSONL index and verify by read-back. */
export async function recordProvenanceGraphItems(
	cwd: string,
	input: { readonly nodes?: readonly unknown[]; readonly edges?: readonly unknown[] },
): Promise<{
	readonly addedNodes: number;
	readonly addedEdges: number;
	readonly snapshot: ProvenanceGraphSnapshot;
	readonly path: string;
}> {
	const incomingNodes: ProvenanceNode[] = (input.nodes ?? []).map((item) => normalizeProvenanceNode(item));
	const incomingEdges: ProvenanceEdge[] = (input.edges ?? []).map((item) => normalizeProvenanceEdge(item));
	if (incomingNodes.length === 0 && incomingEdges.length === 0)
		throw new Error("At least one node or edge is required");
	const target = await resolveTrustedTarget(cwd, PROVENANCE_GRAPH_REL_PATH);
	const existing = await readProvenanceGraph(cwd);
	const nodeMap = new Map(existing.nodes.map((node) => [node.id, node]));
	for (const node of incomingNodes) nodeMap.set(node.id, node);
	const edgeMap = new Map(existing.edges.map((edge) => [`${edge.from}->${edge.to}:${edge.relation}`, edge]));
	for (const edge of incomingEdges) edgeMap.set(`${edge.from}->${edge.to}:${edge.relation}`, edge);
	const lines = [
		...[...nodeMap.values()].map((value) => JSON.stringify({ recordType: "node", value })),
		...[...edgeMap.values()].map((value) => JSON.stringify({ recordType: "edge", value })),
	];
	if (lines.length > MAX_PROVENANCE_GRAPH_RECORDS) {
		throw new Error(`Provenance graph exceeds maximum record limit (${MAX_PROVENANCE_GRAPH_RECORDS})`);
	}
	const serialized = `${lines.join("\n")}\n`;
	if (Buffer.byteLength(serialized, "utf8") > MAX_PROVENANCE_GRAPH_BYTES) {
		throw new Error(`Provenance graph exceeds maximum size (${MAX_PROVENANCE_GRAPH_BYTES} bytes)`);
	}
	await writeFileAtomic(target, serialized);
	const verified = await readProvenanceGraph(cwd);
	if (verified.nodes.length !== nodeMap.size || verified.edges.length !== edgeMap.size)
		throw new Error("Provenance graph read-back verification count mismatch");
	return {
		addedNodes: incomingNodes.length,
		addedEdges: incomingEdges.length,
		snapshot: verified,
		path: target,
	};
}
