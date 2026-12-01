import { relative, sep } from "node:path";
import type { PluginNativeSession } from "@gyoungwe/plugin-api/native";
import type { PluginNativeSessionFacts, PluginRuntimeRootDescription } from "@gyoungwe/plugin-api/runtime";
import { registerPiConnectors } from "../connectors/tools.js";
import { contained, errnoCode, type SourceEntryKind, type SourceFiles } from "../evidence-sources.js";
import { EVIDENCE_READ_TOOLS, registerEvidenceReadTools } from "../evidence-tools.js";
import type { CapabilityCall } from "./capability-fetch.js";
import { registerZoteroStatusTool } from "./zotero-tools.js";

type ChildFacts = Extract<PluginNativeSessionFacts, { kind: "child" }>;

/** Connector declarations are an in-memory registry: no file, network or host capability use. */
const CONNECTOR_TOOLS = ["connector_list", "connector_get"] as const;
/** Every tool a child session with file reads gets; each only reads, and none starts a process. */
export const CHILD_READ_TOOLS = Object.freeze([
	...EVIDENCE_READ_TOOLS,
	...CONNECTOR_TOOLS,
	"research_zotero_status",
] as const);
/** A child without file access (`mcp: none`) gets no workspace, Zotero or network access at all. */
export const CHILD_NO_FILE_TOOLS = Object.freeze([...CONNECTOR_TOOLS]);

/** The host's `files.readBinary` and `document.pdfText` byte limit (`MAX_FILE_BINARY_BYTES`). */
const HOST_MAX_BINARY_BYTES = 8 * 1024 * 1024;
/** `document.pdfText` extracts at most this many leading pages. */
const HOST_PDF_PAGES = 5;

const kindOf = (kind: unknown): SourceEntryKind => (kind === "file" || kind === "directory" ? kind : "other");

/**
 * Source reads through the host's already granted files roots. The managed process may only read
 * its own package, so every read goes to the host, which refuses any write in a read-only session.
 * PDFs are parsed by the host's own sandboxed `document.pdfText`, so this runtime bundles no parser.
 */
export function hostSourceFiles(call: CapabilityCall): SourceFiles {
	const locate = async (path: string) => {
		const roots = (await call("roots.describe", null)) as readonly PluginRuntimeRootDescription[];
		const root = roots
			.filter((item) => item.kind === "files" && contained(item.path, path))
			.sort((a, b) => b.path.length - a.path.length)[0];
		if (!root) throw new Error("The host granted no files root containing this source directory");
		return { root: root.handle, path: relative(root.path, path).split(sep).join("/") };
	};
	return {
		async stat(path) {
			const info = (await call("files.stat", await locate(path))) as {
				kind: unknown;
				version: { size: number };
			};
			return { kind: kindOf(info.kind), size: info.version.size };
		},
		async list(path) {
			try {
				const entries = (await call("files.list", await locate(path))) as { name: string; kind: unknown }[];
				return entries.map((entry) => ({ name: entry.name, kind: kindOf(entry.kind) }));
			} catch (error) {
				if (errnoCode(error) === "ENOENT") return [];
				throw error;
			}
		},
		readText: async (path) => ((await call("files.readText", await locate(path))) as { text: string }).text,
		async readPdfText(path) {
			const { base64 } = (await call("files.readBinary", await locate(path))) as { base64: string };
			const pdf = (await call("document.pdfText", { base64, maxPages: HOST_PDF_PAGES })) as {
				text: string;
				partial: boolean;
			};
			return pdf.partial
				? `${pdf.text}\n[[only the first ${HOST_PDF_PAGES} pages were extracted]]`
				: pdf.text;
		},
		maxPdfBytes: HOST_MAX_BINARY_BYTES,
	};
}

/**
 * A host child session (always read-only): only tools that read, all declared read, with no hooks,
 * commands or publication. The host fact is not a grant; every read still passes the host broker.
 */
export function createResearchChildSession(call: CapabilityCall, facts: ChildFacts): PluginNativeSession {
	const tools = facts.files === "read" ? CHILD_READ_TOOLS : CHILD_NO_FILE_TOOLS;
	return {
		toolEffects: Object.fromEntries(tools.map((tool) => [tool, "read" as const])),
		commandEffects: {},
		eventEffects: {},
		extension: (pi: { registerTool(tool: unknown): void }) => {
			if (facts.files === "read") registerEvidenceReadTools(pi, { files: hostSourceFiles(call) });
			registerPiConnectors(pi);
			if (facts.files === "read") registerZoteroStatusTool(pi, call);
		},
		dispose: () => Promise.resolve(),
	};
}
