import { allowedSegment, RESERVED, validateNote } from "./files.js";
import type { KnowledgeIndexFiles } from "./index-runtime-ports.js";
import { finding, type HealthFinding } from "./kb-health-catalog.js";

const MARKDOWN_LIKE = /\.(?:markdown|mdown|mkdn|mkd|md)$/iu;
const NOTION_ID = /[ _-][0-9a-f]{32}(?:\.[a-z]+)?$/iu;
const LOGSEQ_BACKUP = /^logseq\/(?:bak|version-files)$/u;

/** What one read-only walk of the Vault found: path problems, the indexable notes, attachment names. */
export interface HealthInventory {
	files: number;
	notes: string[];
	/** Lower-cased names of every non-Markdown file, for `![[…]]` embeds. */
	attachments: Set<string>;
	/** Every non-Markdown file, so a move can keep the links to the attachments it carries. */
	attachmentPaths: string[];
	/**
	 * A Logseq graph: a root `logseq/` folder, `pages/` beside `journals/`, or a `pages/` namespace
	 * file. Only there is `key:: value` a page property; in Obsidian it is a Dataview inline field.
	 */
	logseq: boolean;
	findings: HealthFinding[];
}

function isLogseqGraph(rootFolders: Set<string>, findings: HealthFinding[]): boolean {
	return (
		rootFolders.has("logseq") ||
		(rootFolders.has("pages") && rootFolders.has("journals")) ||
		findings.some((item) => item.reason === "logseq-namespace" && item.path.startsWith("pages/"))
	);
}

function nameFindings(path: string, name: string, out: HealthFinding[]): void {
	if (NOTION_ID.test(name)) out.push(finding(path, "notion-id-name"));
	if (/%2F/iu.test(name)) out.push(finding(path, "logseq-namespace"));
}

function reservedCase(path: string, name: string): boolean {
	return (
		!path.includes("/") && RESERVED.some((item) => item.toLowerCase() === name.toLowerCase() && item !== name)
	);
}

/**
 * Lists the Vault through the index's own read port; it never writes and never follows a symlink.
 * Hidden folders (`.obsidian`, `.trash`) are skipped like the index skips them; other ignored
 * folders such as `Attachments/` are only listed for attachment names.
 */
export async function healthInventory(files: KnowledgeIndexFiles): Promise<HealthInventory> {
	const inventory: HealthInventory = {
		files: 0,
		notes: [],
		attachments: new Set(),
		attachmentPaths: [],
		logseq: false,
		findings: [],
	};
	const rootFolders = new Set<string>();
	async function visit(directory: string, indexed: boolean): Promise<void> {
		for (const entry of await files.list(directory)) {
			if (!entry.name || entry.name.startsWith(".")) continue;
			const path = directory ? `${directory}/${entry.name}` : entry.name;
			const allowed = indexed && allowedSegment(entry.name);
			if (entry.kind === "symlink") {
				if (allowed) inventory.findings.push(finding(path, "symlink"));
			} else if (entry.kind === "directory") {
				if (!directory) rootFolders.add(entry.name);
				if (allowed && reservedCase(path, entry.name))
					inventory.findings.push(finding(path, "reserved-case"));
				else if (allowed && LOGSEQ_BACKUP.test(path)) inventory.findings.push(finding(path, "logseq-backup"));
				else {
					if (allowed) nameFindings(path, entry.name, inventory.findings);
					await visit(path, allowed);
				}
			} else if (entry.kind === "file") visitFile(path, entry.name, allowed);
		}
	}
	function visitFile(path: string, name: string, allowed: boolean): void {
		inventory.files++;
		if (!MARKDOWN_LIKE.test(name)) {
			inventory.attachments.add(name.toLowerCase());
			inventory.attachmentPaths.push(path);
			return;
		}
		if (!allowed) return;
		nameFindings(path, name, inventory.findings);
		if (!name.endsWith(".md")) {
			inventory.findings.push(finding(path, "non-md-extension"));
			return;
		}
		validateNote(path);
		inventory.notes.push(path);
	}
	await visit("", true);
	inventory.logseq = isLogseqGraph(rootFolders, inventory.findings);
	return inventory;
}
