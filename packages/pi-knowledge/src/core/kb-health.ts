import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { canRead } from "./files.js";
import type { KnowledgeIndexFiles } from "./index-runtime-ports.js";
import { PROJECT_SLUG } from "./ingest-frontmatter.js";
import { contentHash } from "./ingest-identity.js";
import {
	finding,
	HEALTH_CATEGORIES,
	HEALTH_SCHEMA,
	type HealthFinding,
	type HealthReason,
	type HealthReport,
} from "./kb-health-catalog.js";
import { healthInventory } from "./kb-health-inventory.js";
import { analyseNote, type NoteHealth } from "./kb-health-note.js";
import { noteFilename } from "./note-filename.js";
import { isAttachmentEmbed } from "./note-write.js";

export interface HealthCheckArgs {
	/** The caller's project (absent or null: shared only); other projects' findings are counted, not listed. */
	project?: string | null;
	offset?: number;
	limit?: number;
	category?: string;
}

export interface HealthCheckSource {
	files: KnowledgeIndexFiles;
	revision: number;
	/** The index's per-path read failures, keyed by Vault-relative path. */
	problems: Map<string, string>;
}

const EMPTY_BODY = contentHash("");
const NAV_NAMES = new Set(["index.md", "context.md"]);
const lower = (value: string) => value.toLowerCase();

function groupBy(paths: Iterable<[string, string]>): Map<string, string[]> {
	const groups = new Map<string, string[]>();
	for (const [key, path] of paths) groups.set(key, [...(groups.get(key) ?? []), path]);
	return groups;
}

function linkFindings(notes: Map<string, NoteHealth>, attachments: Set<string>): HealthFinding[] {
	const paths = new Set(notes.keys());
	const byName = groupBy([...paths].map((path) => [lower(noteFilename(path)), path]));
	const rootNames = new Set([...paths].filter((path) => !path.includes("/")).map(lower));
	const out: HealthFinding[] = [];
	for (const [path, note] of notes)
		for (const { target, embed, line } of note.links) {
			const reason = linkProblem(path, target, embed, { paths, byName, rootNames, attachments });
			if (reason) out.push(finding(path, reason, { line, detail: target }));
		}
	return out;
}

function linkProblem(
	path: string,
	target: string,
	embed: boolean,
	vault: {
		paths: Set<string>;
		byName: Map<string, string[]>;
		rootNames: Set<string>;
		attachments: Set<string>;
	},
): HealthReason | null {
	if (embed && isAttachmentEmbed(target)) {
		const name = lower(target.split("/").at(-1) ?? target);
		return vault.attachments.has(name) ? null : "missing-embed";
	}
	const note = target.endsWith(".md") ? target : `${target}.md`;
	if (note.includes("/")) return vault.paths.has(note) ? null : "unresolved-link";
	// The index treats [[Index]] and [[Context]] as the sibling navigation note.
	const sibling = `${path.split("/").slice(0, -1).join("/")}/${note}`;
	if ((target === "Index" || target === "Context") && vault.paths.has(sibling)) return null;
	const matches = vault.byName.get(lower(note))?.length ?? 0;
	if (matches === 1) return null;
	if (matches > 1) return "ambiguous-link";
	return vault.rootNames.has(lower(note)) ? "root-note-link" : "unresolved-link";
}

function groupFindings(
	groups: Map<string, string[]>,
	reason: HealthReason,
	detail: boolean,
): HealthFinding[] {
	const related = new Map<string, { keys: Set<string>; others: Set<string> }>();
	for (const [key, paths] of groups) {
		if (paths.length < 2) continue;
		for (const path of paths) {
			const entry = related.get(path) ?? { keys: new Set(), others: new Set() };
			entry.keys.add(key);
			for (const other of paths) if (other !== path) entry.others.add(other);
			related.set(path, entry);
		}
	}
	return [...related].map(([path, { keys, others }]) =>
		finding(path, reason, {
			related: [...others].sort(),
			...(detail ? { detail: [...keys].join(", ") } : {}),
		}),
	);
}

function duplicateFindings(notes: Map<string, NoteHealth>): HealthFinding[] {
	// Root notes and canonical sibling navigation notes (Index.md / Context.md) are not ambiguous bare-link duplicates.
	const named = [...notes.keys()].filter(
		(path) => path.includes("/") && !NAV_NAMES.has(lower(noteFilename(path))),
	);
	const entries = [...notes];
	return [
		...groupFindings(
			groupBy(named.map((path) => [lower(noteFilename(path)), path])),
			"duplicate-name",
			false,
		),
		...groupFindings(
			groupBy(entries.flatMap(([path, note]) => note.identities.map((key): [string, string] => [key, path]))),
			"same-identity",
			true,
		),
		...groupFindings(
			groupBy(
				entries
					.filter(([, note]) => note.contentHash !== EMPTY_BODY)
					.map(([path, note]): [string, string] => [note.contentHash, path]),
			),
			"same-content",
			false,
		),
	];
}

function invisibleFindings(paths: string[]): HealthFinding[] {
	const folders = groupBy(
		paths
			.map((path) => path.split("/"))
			.filter((parts) => parts[0] === "Projects" && parts.length > 2 && !PROJECT_SLUG.test(parts[1] ?? ""))
			.map((parts): [string, string] => [`Projects/${parts[1]}`, parts.join("/")]),
	);
	return [...folders].map(([folder, notes]) =>
		finding(folder, "project-folder", { detail: `${notes.length} notes` }),
	);
}

const listable = (item: HealthFinding, project: string | null | undefined) =>
	item.reason === "project-folder" || canRead(item.path, project ?? null);

function page(
	all: HealthFinding[],
	source: HealthCheckSource,
	args: HealthCheckArgs,
	scanned: HealthReport["scanned"],
) {
	const order = (item: HealthFinding) => HEALTH_CATEGORIES.indexOf(item.category);
	all.sort((a, b) => order(a) - order(b) || a.path.localeCompare(b.path) || (a.line ?? 0) - (b.line ?? 0));
	const counts = Object.fromEntries(
		HEALTH_CATEGORIES.map((category) => [category, 0]),
	) as HealthReport["counts"];
	const reasons: HealthReport["reasons"] = {};
	for (const item of all) {
		counts[item.category]++;
		reasons[item.reason] = (reasons[item.reason] ?? 0) + 1;
	}
	const visible = all
		.filter((item) => listable(item, args.project) && (!args.category || item.category === args.category))
		.map((item) => {
			if (!item.related) return item;
			const related = item.related.filter((path) => canRead(path, args.project ?? null));
			const { related: _ignored, ...rest } = item;
			return related.length > 0 ? { ...rest, related } : rest;
		});
	const offset = Math.max(0, Math.floor(args.offset ?? 0));
	const limit = Math.max(1, Math.min(100, Math.floor(args.limit ?? 50)));
	const report: HealthReport = {
		schema: HEALTH_SCHEMA,
		revision: source.revision,
		scanned,
		total: all.length,
		counts,
		reasons,
		listed: visible.length,
		offset,
		limit,
		items: visible.slice(offset, offset + limit),
	};
	return report;
}

/** One read-only pass over the Vault; the report holds whole-Vault counts and one page of findings. */
export async function runHealthCheck(
	source: HealthCheckSource,
	args: HealthCheckArgs,
): Promise<HealthReport> {
	if (args.category !== undefined && !HEALTH_CATEGORIES.some((category) => category === args.category))
		throw new Error(`Unknown health category: ${args.category}`);
	const inventory = await healthInventory(source.files);
	const findings = [...inventory.findings, ...invisibleFindings(inventory.notes)];
	const notes = new Map<string, NoteHealth>();
	for (const path of inventory.notes) {
		const problem = source.problems.get(path);
		if (problem) {
			findings.push(finding(path, /1 MiB/u.test(problem) ? "too-large" : "unreadable", { detail: problem }));
			continue;
		}
		let bytes: Uint8Array;
		try {
			bytes = await source.files.readBytes(path);
		} catch (error) {
			const detail = errorMessage(error);
			findings.push(finding(path, /1 MiB/u.test(detail) ? "too-large" : "unreadable", { detail }));
			continue;
		}
		const note = analyseNote(path, bytes);
		// Outside a Logseq graph `key:: value` is a Dataview inline field, not a page property.
		findings.push(...note.findings.filter((item) => inventory.logseq || item.reason !== "logseq-properties"));
		notes.set(path, note);
	}
	findings.push(...linkFindings(notes, inventory.attachments), ...duplicateFindings(notes));
	return page(findings, source, args, { files: inventory.files, notes: inventory.notes.length });
}
