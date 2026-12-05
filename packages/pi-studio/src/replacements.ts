import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ReplacementSuggestion } from "./contracts.js";

interface BuiltinReplacement {
	replacement: string;
	note: string;
}

const BUILTIN_REPLACEMENTS: Readonly<Record<string, BuiltinReplacement>> = {
	"node-fetch": { replacement: "globalThis.fetch (Node 22 built-in)", note: "Zero-dependency HTTP client" },
	"cross-fetch": { replacement: "globalThis.fetch (Node 22 built-in)", note: "Native fetch is built in" },
	"isomorphic-fetch": {
		replacement: "globalThis.fetch (Node 22 built-in)",
		note: "Native fetch is built in",
	},
	axios: { replacement: "globalThis.fetch + AbortSignal.timeout()", note: "Avoid heavy HTTP wrapper" },
	got: {
		replacement: "globalThis.fetch + AbortSignal.timeout()",
		note: "Native fetch covers most HTTP calls",
	},
	glob: { replacement: "node:fs/promises glob()", note: "Native Node 22 glob iterator" },
	globby: { replacement: "node:fs/promises glob()", note: "Native Node 22 glob iterator" },
	"fast-glob": { replacement: "node:fs/promises glob()", note: "Native Node 22 glob iterator" },
	rimraf: {
		replacement: "fs.rm(path, { recursive: true, force: true })",
		note: "Built into node:fs/promises",
	},
	mkdirp: { replacement: "fs.mkdir(path, { recursive: true })", note: "Built into node:fs/promises" },
	uuid: { replacement: "crypto.randomUUID()", note: "Built into node:crypto" },
	"node-uuid": { replacement: "crypto.randomUUID()", note: "Built into node:crypto" },
	chalk: { replacement: "util.styleText(format, text)", note: "Built into node:util on Node 22" },
	kleur: { replacement: "util.styleText(format, text)", note: "Built into node:util on Node 22" },
	minimist: { replacement: "util.parseArgs()", note: "Built into node:util" },
	yargs: { replacement: "util.parseArgs()", note: "Use native parseArgs for simple CLIs" },
	"deep-clone": { replacement: "structuredClone()", note: "Native ES/Node built-in" },
	"clone-deep": { replacement: "structuredClone()", note: "Native ES/Node built-in" },
	"object-assign": { replacement: "Object.assign() or object spread", note: "Native ES2015+" },
	"left-pad": { replacement: "String.prototype.padStart()", note: "Native ES2017+" },
	"is-array": { replacement: "Array.isArray()", note: "Native JS built-in" },
	"lodash.clonedeep": { replacement: "structuredClone()", note: "Native deep clone" },
	"lodash.get": { replacement: "Optional chaining (?.)", note: "Native JS syntax" },
	"lodash.uniq": { replacement: "[...new Set(items)]", note: "Native Set deduplication" },
	"lodash.flatten": { replacement: "Array.prototype.flat()", note: "Native array method" },
	"lodash.merge": { replacement: "Structured merge helper or Object.assign", note: "Avoid lodash micro-pkg" },
	lodash: { replacement: "Native Array/Object/Set/Map methods", note: "Prefer native JS primitives" },
};

const MANIFEST_FILES = ["native.json", "micro-utilities.json", "preferred.json"] as const;

interface ManifestReplacementEntry {
	id?: string;
	type?: string;
	moduleName?: string;
	replacement?: string;
	note?: string;
}

interface ManifestMappingEntry {
	moduleName?: string;
	replacements?: Array<string | ManifestReplacementEntry>;
}

interface ManifestDocument {
	mappings?: Record<string, ManifestMappingEntry>;
	replacements?: Record<string, ManifestReplacementEntry>;
}

function summarizeManifestReplacement(
	entry: ManifestMappingEntry,
	replacements: Record<string, ManifestReplacementEntry> | undefined,
): string | undefined {
	const list = entry.replacements ?? [];
	for (const item of list) {
		if (typeof item === "string") {
			const detail = replacements?.[item];
			return detail?.id ?? item;
		}
		if (item && typeof item === "object") {
			if (typeof item.replacement === "string" && item.replacement) return item.replacement;
			if (typeof item.id === "string" && item.id) return item.id;
			if (typeof item.moduleName === "string" && item.moduleName) return item.moduleName;
		}
	}
	return undefined;
}

async function loadManifestLookup(manifestDir: string): Promise<Map<string, ReplacementSuggestion>> {
	const map = new Map<string, ReplacementSuggestion>();
	if (!existsSync(manifestDir)) return map;
	for (const filename of MANIFEST_FILES) {
		const fullPath = join(manifestDir, filename);
		if (!existsSync(fullPath)) continue;
		try {
			const parsed = JSON.parse(await readFile(fullPath, "utf8")) as ManifestDocument;
			const mappings = parsed.mappings ?? {};
			for (const [pkg, mapping] of Object.entries(mappings)) {
				const key = pkg.toLowerCase();
				if (map.has(key)) continue;
				const replacement = summarizeManifestReplacement(mapping, parsed.replacements);
				if (replacement) {
					map.set(key, {
						packageName: pkg,
						replacement,
						source: "manifest",
						note: `From ${filename}`,
					});
				}
			}
		} catch {
			// Ignore malformed optional local manifest files; builtin dictionary remains active.
		}
	}
	return map;
}

function extractCandidatePackages(query: string, packagesToCheck: string[]): string[] {
	const set = new Set<string>();
	for (const pkg of packagesToCheck) {
		const trimmed = pkg.trim().toLowerCase();
		if (trimmed) set.add(trimmed);
	}
	const lowered = query.toLowerCase();
	for (const builtinPkg of Object.keys(BUILTIN_REPLACEMENTS)) {
		if (lowered.includes(builtinPkg)) set.add(builtinPkg);
	}
	for (const token of lowered.split(/[\s,;:()[\]{}'"`]+/u)) {
		if (token.length >= 2 && /^[a-z0-9@/_.-]+$/u.test(token)) {
			set.add(token);
		}
	}
	return [...set].sort();
}

export async function findNativeReplacements(
	query: string,
	packagesToCheck: string[] = [],
	manifestDir = join(homedir(), ".agents", "skills", "module-replacements", "vendor", "manifests"),
): Promise<ReplacementSuggestion[]> {
	const candidates = extractCandidatePackages(query, packagesToCheck);
	if (candidates.length === 0) return [];
	const manifestLookup = await loadManifestLookup(manifestDir);
	const results: ReplacementSuggestion[] = [];
	const seen = new Set<string>();
	for (const candidate of candidates) {
		if (seen.has(candidate)) continue;
		const builtin = BUILTIN_REPLACEMENTS[candidate];
		if (builtin) {
			seen.add(candidate);
			results.push({
				packageName: candidate,
				replacement: builtin.replacement,
				source: "builtin",
				note: builtin.note,
			});
			continue;
		}
		if (candidate.startsWith("lodash.")) {
			seen.add(candidate);
			results.push({
				packageName: candidate,
				replacement: "Native Array/Object/ES2024 methods",
				source: "builtin",
				note: "Avoid single-function lodash.* packages",
			});
			continue;
		}
		const fromManifest = manifestLookup.get(candidate);
		if (fromManifest) {
			seen.add(candidate);
			results.push(fromManifest);
		}
	}
	return results;
}
