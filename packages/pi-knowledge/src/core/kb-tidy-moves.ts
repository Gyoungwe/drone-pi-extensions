import { RESERVED } from "./files.js";
import { PROJECT_SLUG } from "./ingest-frontmatter.js";
import type { HealthFinding } from "./kb-health-catalog.js";
import { inside, type TidyMove, type TidyNotice } from "./kb-tidy-catalog.js";
import { allocateProjectSlugs, slugifyProjectName } from "./kb-tidy-slug.js";

const NOTION_ID = /[ _-][0-9a-f]{32}(?=\.[a-z]+$|$)/iu;
const lower = (value: string) => value.toLowerCase();
const parentOf = (path: string) => path.split("/").slice(0, -1).join("/");
const nameOf = (path: string) => path.split("/").at(-1) ?? path;
const sibling = (path: string, name: string) => (parentOf(path) ? `${parentOf(path)}/${name}` : name);

/** Deterministic ASCII lower-case hyphen slug for a project folder (supports Chinese/mixed names). */
export const projectSlug = (name: string, overrides?: Readonly<Record<string, string>>) =>
	slugifyProjectName(name, overrides);

function proposed(finding: HealthFinding): Omit<TidyMove, "from"> | null {
	const name = nameOf(finding.path);
	if (finding.reason === "reserved-case") {
		const canonical = RESERVED.find((item) => lower(item) === lower(name));
		return canonical ? { to: canonical, reason: "reserved-case" } : null;
	}
	if (finding.reason === "notion-id-name")
		return { to: sibling(finding.path, name.replace(NOTION_ID, "")), reason: "notion-id-name" };
	if (finding.reason === "logseq-namespace")
		return { to: sibling(finding.path, name.replaceAll(/%2F/giu, "/")), reason: "logseq-namespace" };
	return null;
}

function projectFolders(notes: string[]): HealthFinding[] {
	const folders = new Set(
		notes
			.map((path) => path.split("/"))
			.filter((parts) => parts[0] === "Projects" && parts.length > 2 && !PROJECT_SLUG.test(parts[1] ?? ""))
			.map((parts) => `Projects/${parts[1]}`),
	);
	return [...folders].map((path) => ({ path, reason: "project-folder" }) as HealthFinding);
}

/**
 * One move list for the host's batch move: canonical folder case, project folder slugs, Notion IDs
 * and Logseq `%2F` names. A move nested in another one waits for the next plan (the host takes no
 * nested entries); a target another note, attachment or move already uses is left for the user.
 */
export function planMoves(
	findings: HealthFinding[],
	notes: string[],
	attachments: readonly string[] = [],
	slugOverrides?: Readonly<Record<string, string>>,
): { moves: TidyMove[]; notices: TidyNotice[] } {
	const candidates: TidyMove[] = [];
	const notices: TidyNotice[] = [];
	const notice = (path: string, reason: string, detail?: string) =>
		notices.push({ path, category: "moves", reason, ...(detail ? { detail } : {}) });
	const projectFindings = projectFolders(notes);
	const allocatedSlugs = allocateProjectSlugs(
		projectFindings.map((finding) => nameOf(finding.path)),
		slugOverrides,
	);
	for (const finding of [...findings, ...projectFindings]) {
		const move =
			finding.reason === "project-folder"
				? {
						to: `Projects/${allocatedSlugs.get(nameOf(finding.path)) ?? projectSlug(nameOf(finding.path), slugOverrides)}`,
						reason: "project-folder" as const,
					}
				: proposed(finding);
		if (!move || move.to === finding.path) continue;
		if (move.to === "Projects/" || nameOf(move.to) === "") notice(finding.path, "no-valid-name");
		else candidates.push({ from: finding.path, ...move });
	}
	// Code-point order keeps the plan (and its ID) independent of the runtime locale.
	candidates.sort(
		(a, b) => a.from.split("/").length - b.from.split("/").length || (a.from < b.from ? -1 : 1),
	);
	const moves: TidyMove[] = [];
	const taken = new Set([...notes, ...attachments].map(lower));
	for (const move of candidates) {
		if (moves.some((other) => inside(move.from, other.from) || inside(other.from, move.from)))
			notice(move.from, "nested-move-later", move.to);
		else if (
			(lower(move.to) !== lower(move.from) && [...taken].some((path) => inside(path, lower(move.to)))) ||
			moves.some((other) => lower(other.to) === lower(move.to))
		)
			notice(move.from, "target-exists", move.to);
		else moves.push(move);
	}
	return { moves, notices };
}
