import { readFile, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { isPathInside, isValidSlug, parseSkillDocument, sha256Text } from "./frontmatter.js";

export const MAX_IMPORT_BYTES = 1024 * 1024;
const SCRIPT_PREVIEW_BYTES = 8 * 1024;
const SHORTHAND_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)@([A-Za-z0-9_.-]+)$/u;
const GH_BLOB_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.+)$/u;
const GH_TREE_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.+)$/u;

export interface ResolvedImportPayload {
	resolvedSource: string;
	name: string;
	content: string;
	sha256: string;
	bytes: number;
}

async function fetchLimitedText(url: string, fetchImpl: typeof fetch): Promise<string> {
	const response = await fetchImpl(url, {
		redirect: "follow",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		throw new Error(`HTTP ${response.status} fetching ${url}`);
	}
	const declaredLength = Number(response.headers.get("content-length") ?? "0");
	if (Number.isFinite(declaredLength) && declaredLength > MAX_IMPORT_BYTES) {
		throw new Error(`Remote file exceeds 1 MB limit (${declaredLength} bytes)`);
	}
	const arrayBuffer = await response.arrayBuffer();
	if (arrayBuffer.byteLength > MAX_IMPORT_BYTES) {
		throw new Error(`Remote file exceeds 1 MB limit (${arrayBuffer.byteLength} bytes)`);
	}
	return Buffer.from(arrayBuffer).toString("utf8");
}

function resolveSkillCandidateUrls(source: string): string[] {
	const trimmed = source.trim();
	const shorthand = SHORTHAND_RE.exec(trimmed);
	if (shorthand) {
		const [, owner, repo, skill] = shorthand;
		return [
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/skills/${skill}/SKILL.md`,
			`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${skill}/SKILL.md`,
		];
	}
	const blobMatch = GH_BLOB_RE.exec(trimmed);
	if (blobMatch) {
		const [, owner, repo, ref, filePath] = blobMatch;
		return [`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${filePath}`];
	}
	const treeMatch = GH_TREE_RE.exec(trimmed);
	if (treeMatch) {
		const [, owner, repo, ref, subPath] = treeMatch;
		const normalizedSub = subPath.replace(/\/+$/u, "");
		const target = normalizedSub.endsWith("SKILL.md") ? normalizedSub : `${normalizedSub}/SKILL.md`;
		return [`https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${target}`];
	}
	if (trimmed.startsWith("https://")) {
		const parsed = new URL(trimmed);
		if (!parsed.pathname.endsWith("/SKILL.md") && parsed.pathname !== "/SKILL.md") {
			throw new Error("Direct HTTPS skill URL must point to a SKILL.md file");
		}
		return [trimmed];
	}
	return [];
}

export async function resolveSkillImport(
	source: string,
	fetchImpl: typeof fetch = globalThis.fetch,
): Promise<ResolvedImportPayload> {
	const trimmed = source.trim();
	let content = "";
	let resolvedSource = "";

	if (isAbsolute(trimmed)) {
		const skillFile = trimmed.endsWith("SKILL.md") ? trimmed : join(trimmed, "SKILL.md");
		const info = await stat(skillFile);
		if (!info.isFile()) throw new Error(`Not a file: ${skillFile}`);
		if (info.size > MAX_IMPORT_BYTES) {
			throw new Error(`Local SKILL.md exceeds 1 MB limit (${info.size} bytes)`);
		}
		content = await readFile(skillFile, "utf8");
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
				content = await fetchLimitedText(url, fetchImpl);
				resolvedSource = url;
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
	const resolvedCwd = resolve(cwd);
	const resolvedScript = resolve(resolvedCwd, scriptPath);
	if (!isPathInside(resolvedCwd, resolvedScript)) {
		throw new Error(`Script path escapes workspace cwd: ${scriptPath}`);
	}
	const ext = extname(resolvedScript);
	const { bin, label } = interpreterForExtension(ext);
	const rawBuffer = await readFile(resolvedScript);
	const headText = rawBuffer.subarray(0, SCRIPT_PREVIEW_BYTES).toString("utf8");
	const usage = extractUsageSummary(headText);
	const baseSlug = sanitizeToolIdentifier(customName ?? basename(resolvedScript, ext));
	const fileSlug = baseSlug.replaceAll("_", "-");
	const toolName = baseSlug.replaceAll("-", "_");
	if (!isValidSlug(fileSlug)) {
		throw new Error(`Invalid generated extension name: ${fileSlug}`);
	}
	const relScript = relative(resolvedCwd, resolvedScript).replaceAll("\\", "/");
	const code = renderScriptWrapperSource({
		relScript,
		interpreter: bin,
		toolName,
		scriptBaseName: basename(resolvedScript),
		label,
		usage,
	});
	return {
		resolvedSource: resolvedScript,
		name: fileSlug,
		content: code,
		sha256: sha256Text(code),
		bytes: Buffer.byteLength(code, "utf8"),
	};
}
