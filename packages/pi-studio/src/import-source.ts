import { constants as fsConstants, lstatSync, readlinkSync } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { isPathInside, isValidSlug, parseSkillDocument, sha256Text } from "./frontmatter.js";
import { assertSafeHttpsUrl, type DnsLookupFn, fetchSafeHttpsText } from "./url-guard.js";

export const MAX_IMPORT_BYTES = 1024 * 1024;
const SCRIPT_PREVIEW_BYTES = 8 * 1024;
const SAFE_SEGMENT_RE = /^[A-Za-z0-9_.-]+$/u;
const SHORTHAND_RE = /^([^/\s@]+)\/([^/\s@]+)@([^\s@]+)$/u;
const DARWIN_SYSTEM_LINKS = new Map<string, string>([
	["/var", "private/var"],
	["/tmp", "private/tmp"],
	["/etc", "private/etc"],
]);

export function assertNoLocalSymlinkAncestors(rawPath: string): string {
	const cleaned = resolve(rawPath.replace(/[\\/]+$/u, "") || rawPath);
	const root = parse(cleaned).root;
	const segments = cleaned
		.slice(root.length)
		.split(/[\\/]+/u)
		.filter(Boolean);
	let cursor = root;
	for (const seg of segments) {
		cursor = join(cursor, seg);
		const info = lstatSync(cursor);
		if (!info.isSymbolicLink()) continue;
		if (process.platform === "darwin" && DARWIN_SYSTEM_LINKS.get(cursor) === readlinkSync(cursor)) {
			continue;
		}
		throw new Error(`Refused symlink in local skill path: ${cursor}`);
	}
	return cleaned;
}

export async function readLocalRegularFileNoFollow(filePath: string, maxBytes: number): Promise<Buffer> {
	if (fsConstants.O_NOFOLLOW === undefined && (await lstat(filePath)).isSymbolicLink()) {
		throw new Error(`Refused symlink inside local skill path: ${filePath}`);
	}
	const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
	let handle: Awaited<ReturnType<typeof open>>;
	try {
		handle = await open(filePath, flags);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ELOOP") {
			throw new Error(`Refused symlink inside local skill path: ${filePath}`);
		}
		throw error;
	}
	try {
		const info = await handle.stat();
		if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
		if (info.size > maxBytes) {
			throw new Error(`File ${filePath} exceeds max file size (${maxBytes} bytes).`);
		}
		const content = await handle.readFile();
		if (content.byteLength > maxBytes) {
			throw new Error(`File ${filePath} exceeds max file size (${maxBytes} bytes).`);
		}
		return content;
	} finally {
		await handle.close();
	}
}

export interface ResolvedImportPayload {
	resolvedSource: string;
	name: string;
	content: string;
	sha256: string;
	bytes: number;
}

function isSafePathSegment(segment: string): boolean {
	return SAFE_SEGMENT_RE.test(segment) && segment !== "." && segment !== ".." && !segment.includes("..");
}

function assertSafeRelativeSegments(segments: string[], label: string): string[] {
	if (segments.length === 0) throw new Error(`Invalid empty ${label} path.`);
	for (const seg of segments) {
		if (
			!seg ||
			seg === "." ||
			seg === ".." ||
			seg.includes("/") ||
			seg.includes("\\") ||
			seg.includes("\0")
		) {
			throw new Error(`Unsafe ${label} path segment rejected: ${seg}`);
		}
	}
	return segments;
}

export function rawUrlPathHasUnsafeSegment(rawUrl: string): boolean {
	const afterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//u, "");
	const slashIdx = afterScheme.indexOf("/");
	if (slashIdx < 0) return false;
	const rawPath = (afterScheme.slice(slashIdx + 1).split(/[?#]/u)[0] ?? "").replace(/\/+$/u, "");
	if (!rawPath) return false;
	return rawPath.split("/").some((segment) => {
		if (segment === "") return true;
		try {
			const decoded = decodeURIComponent(segment);
			return decoded === "." || decoded === ".." || decoded.includes("/") || decoded.includes("\\");
		} catch {
			return true;
		}
	});
}

function resolveSkillCandidateUrls(source: string): string[] {
	const trimmed = source.trim();
	const shorthand = SHORTHAND_RE.exec(trimmed);
	if (shorthand) {
		const [, owner, rawRepo, rawSkill] = shorthand;
		const repo = rawRepo?.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
		if (!owner || !repo || !isSafePathSegment(owner) || !isSafePathSegment(repo)) {
			throw new Error(`Unsafe skill shorthand repository: ${trimmed}`);
		}
		const skillSegments = (rawSkill ?? "").split("/");
		assertSafeRelativeSegments(skillSegments, "skill");
		const encodedSkill = skillSegments.map(encodeURIComponent).join("/");
		return [
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/skills/${encodedSkill}/SKILL.md`,
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${encodedSkill}/SKILL.md`,
		];
	}

	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/u.test(trimmed)) {
		const parsed = assertSafeHttpsUrl(trimmed);
		if (rawUrlPathHasUnsafeSegment(trimmed)) {
			throw new Error(`Unsafe path segment in skill URL: ${trimmed}`);
		}
		if (parsed.hostname.toLowerCase() === "github.com") {
			const rawParts = parsed.pathname.split("/").filter(Boolean);
			const parts = rawParts.map((part) => {
				try {
					return decodeURIComponent(part);
				} catch {
					throw new Error(`Malformed percent-encoding in GitHub URL: ${trimmed}`);
				}
			});
			const [owner, rawRepo, mode, ref, ...rest] = parts;
			if ((mode === "blob" || mode === "tree") && owner && rawRepo && ref) {
				const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
				if (
					!isSafePathSegment(owner) ||
					!isSafePathSegment(repo) ||
					!ref ||
					ref.length > 128 ||
					ref === "." ||
					ref.includes("..") ||
					ref.startsWith("-") ||
					/[\s\\?#]/u.test(ref)
				) {
					throw new Error(`Unsafe GitHub repository or ref segment: ${trimmed}`);
				}
				assertSafeRelativeSegments(rest, "GitHub skill");
				const encodedRest = rest.map(encodeURIComponent);
				if (mode === "tree" && rest.at(-1) !== "SKILL.md") {
					encodedRest.push("SKILL.md");
				}
				return [
					`https://raw.githubusercontent.com/${owner}/${repo}/${encodeURIComponent(ref)}/${encodedRest.join("/")}`,
				];
			}
		}
		const lastSegment = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
		if (lastSegment.toLowerCase() !== "skill.md") {
			throw new Error("Direct HTTPS skill URL must point to a SKILL.md file");
		}
		return [parsed.href];
	}

	return [];
}

export async function resolveSkillImport(
	source: string,
	fetchImpl: typeof fetch = globalThis.fetch,
	lookupImpl?: DnsLookupFn,
): Promise<ResolvedImportPayload> {
	const trimmed = source.trim();
	let content = "";
	let resolvedSource = "";

	if (isAbsolute(trimmed)) {
		const safeTarget = assertNoLocalSymlinkAncestors(trimmed);
		const skillFile = basename(safeTarget) === "SKILL.md" ? safeTarget : join(safeTarget, "SKILL.md");
		assertNoLocalSymlinkAncestors(skillFile);
		const buf = await readLocalRegularFileNoFollow(skillFile, MAX_IMPORT_BYTES);
		content = buf.toString("utf8");
		resolvedSource = skillFile;
	} else {
		const candidates = resolveSkillCandidateUrls(trimmed);
		if (candidates.length === 0) {
			throw new Error(
				"Unsupported skill source. Expected owner/repo@skill, GitHub blob/tree URL, https://.../SKILL.md, or absolute local directory.",
			);
		}
		let lastError: unknown;
		for (const url of candidates) {
			try {
				const fetched = await fetchSafeHttpsText(url, MAX_IMPORT_BYTES, fetchImpl, lookupImpl);
				content = fetched.text;
				resolvedSource = fetched.finalUrl;
				break;
			} catch (error) {
				lastError = error;
			}
		}
		if (!resolvedSource) {
			throw new Error(
				`Failed to fetch skill from ${trimmed}: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
			);
		}
	}

	const parsed = parseSkillDocument(content);
	if (!parsed.hasFrontmatter || !parsed.name || !parsed.description) {
		throw new Error("Invalid SKILL.md: YAML frontmatter must include non-empty name and description.");
	}
	if (!isValidSlug(parsed.name)) {
		throw new Error(`Invalid skill name "${parsed.name}": must match [a-z0-9][a-z0-9._-]* without "..".`);
	}
	const bytes = Buffer.byteLength(content, "utf8");
	return {
		resolvedSource,
		name: parsed.name,
		content,
		sha256: sha256Text(content),
		bytes,
	};
}

function interpreterForExtension(ext: string): { bin: string; label: string } {
	if (ext === ".py") return { bin: "python3", label: "Python" };
	if (ext === ".R" || ext === ".r") return { bin: "Rscript", label: "R" };
	if (ext === ".sh") return { bin: "bash", label: "Shell" };
	throw new Error(`Unsupported script extension "${ext}". Only .py, .R, and .sh are supported.`);
}

function extractUsageSummary(headText: string): string {
	const commentLines = headText
		.split(/\r?\n/u)
		.map((line) => line.trim())
		.filter((line) => line.startsWith("#") && !line.startsWith("#!"))
		.map((line) => line.replace(/^#+\s*/u, "").trim())
		.filter((line) => line.length > 0)
		.slice(0, 4);
	if (commentLines.length === 0) return "Run local workspace script with explicit argument array.";
	return commentLines.join(" ").replaceAll('"', "'").slice(0, 220);
}

function sanitizeToolIdentifier(raw: string): string {
	const normalized = raw
		.toLowerCase()
		.replaceAll(/[^a-z0-9_-]+/gu, "_")
		.replaceAll(/^_+|_+$/gu, "");
	return normalized.slice(0, 48) || "script_tool";
}

function renderScriptWrapperSource(params: {
	relScript: string;
	interpreter: string;
	toolName: string;
	scriptBaseName: string;
	label: string;
	usage: string;
}): string {
	const piAgentPkg = ["@earendil-works", "pi-coding-agent"].join("/");
	return [
		'import { execFile } from "node:child_process";',
		'import { resolve } from "node:path";',
		'import { promisify } from "node:util";',
		`import type { ExtensionAPI } from "${piAgentPkg}";`,
		'import { Type } from "typebox";',
		"",
		"const runFile = promisify(execFile);",
		`const SCRIPT_REL_PATH = ${JSON.stringify(params.relScript)};`,
		`const INTERPRETER = ${JSON.stringify(params.interpreter)};`,
		"",
		"const params = Type.Object(",
		"\t{",
		"\t\targs: Type.Optional(Type.Array(Type.String({ maxLength: 512 }), { maxItems: 64 })),",
		"\t},",
		"\t{ additionalProperties: false },",
		");",
		"",
		"export default function registerWrappedScript(pi: ExtensionAPI): void {",
		"\tpi.registerTool({",
		`\t\tname: ${JSON.stringify(params.toolName)},`,
		`\t\tlabel: ${JSON.stringify(`Run ${params.scriptBaseName} (${params.label})`)},`,
		'\t\texposure: "deferred",',
		"\t\tannotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },",
		`\t\tdescription: ${JSON.stringify(params.usage)},`,
		"\t\tparameters: params,",
		"\t\texecute: async (_id, input, _signal, _onUpdate, ctx) => {",
		"\t\t\tconst scriptFullPath = resolve(ctx.cwd, SCRIPT_REL_PATH);",
		"\t\t\tconst { stdout, stderr } = await runFile(INTERPRETER, [scriptFullPath, ...(input.args ?? [])], {",
		"\t\t\t\tcwd: ctx.cwd,",
		"\t\t\t\tshell: false,",
		"\t\t\t\ttimeout: 120_000,",
		"\t\t\t\tmaxBuffer: 8 * 1024 * 1024,",
		"\t\t\t});",
		'\t\t\tconst text = [stdout.trim(), stderr.trim()].filter(Boolean).join("\\n") || "(no output)";',
		'\t\t\treturn { content: [{ type: "text", text }], details: { v: 1, script: SCRIPT_REL_PATH } };',
		"\t\t},",
		"\t});",
		"}",
		"",
	].join("\n");
}

export async function buildScriptWrapperImport(
	scriptPath: string,
	cwd: string,
	customName?: string,
): Promise<ResolvedImportPayload> {
	if (customName && (customName.includes("/") || customName.includes("\\") || customName.includes(".."))) {
		throw new Error(`Unsafe custom extension name rejected: ${customName}`);
	}
	const resolvedCwd = resolve(cwd);
	const resolvedScript = resolve(resolvedCwd, scriptPath);
	if (!isPathInside(resolvedCwd, resolvedScript)) {
		throw new Error(`Script path escapes workspace cwd: ${scriptPath}`);
	}
	const realCwd = await realpath(resolvedCwd);
	const realScript = await realpath(resolvedScript);
	if (!isPathInside(realCwd, realScript)) {
		throw new Error(`Script symlink escapes workspace cwd: ${scriptPath}`);
	}
	const ext = extname(realScript);
	const { bin, label } = interpreterForExtension(ext);
	const rawBuffer = await readFile(realScript);
	const headText = rawBuffer.subarray(0, SCRIPT_PREVIEW_BYTES).toString("utf8");
	const usage = extractUsageSummary(headText);
	const baseSlug = sanitizeToolIdentifier(customName ?? basename(resolvedScript, ext));
	const fileSlug = baseSlug.replaceAll("_", "-");
	const toolName = baseSlug.replaceAll("-", "_");
	if (!isValidSlug(fileSlug)) {
		throw new Error(`Invalid generated extension name: ${fileSlug}`);
	}
	const rawRel = relative(realCwd, realScript);
	const relScript = sep === "\\" ? rawRel.replaceAll("\\", "/") : rawRel;
	const code = renderScriptWrapperSource({
		relScript,
		interpreter: bin,
		toolName,
		scriptBaseName: basename(resolvedScript),
		label,
		usage,
	});
	return {
		resolvedSource: realScript,
		name: fileSlug,
		content: code,
		sha256: sha256Text(code),
		bytes: Buffer.byteLength(code, "utf8"),
	};
}
