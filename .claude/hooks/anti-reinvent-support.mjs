import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { hookEnv, readJsonSafe, stateRoot, TWELVE_HOURS_MS, writeJsonSafe } from "./hook-runtime.mjs";

const REPO_ROOT_FALLBACK = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEP_SECTIONS = ["dependencies", "devDependencies", "optionalDependencies"];
const SOURCE_EXT_RE = /\.(?:ts|tsx|mts|mjs)$/;
const SOURCE_SKIP_RE =
	/(?:^|\/)(?:dist|out|coverage|node_modules|__tests__|fixtures)\/|^packages\/pi-knowledge\/lib\/|\.d\.ts$|\.(?:test|spec)\.[cm]?[jt]sx?$/;

export function isSourceTargetFile(relPath) {
	const norm = relPath.replaceAll("\\", "/");
	return SOURCE_EXT_RE.test(norm) && !SOURCE_SKIP_RE.test(norm);
}

export function e18eManifestDir() {
	return (
		process.env.DRONE_E18E_MANIFEST_DIR ||
		join(homedir(), ".agents", "skills", "module-replacements", "vendor", "manifests")
	);
}

export function loadE18eCatalog() {
	const dir = e18eManifestDir();
	if (!existsSync(dir)) return null;
	const mappings = {};
	const replacements = {};
	let loaded = 0;
	for (const name of ["native.json", "micro-utilities.json", "preferred.json"]) {
		const data = readJsonSafe(join(dir, name));
		if (!data) continue;
		loaded++;
		Object.assign(mappings, data.mappings ?? {});
		Object.assign(replacements, data.replacements ?? {});
	}
	return loaded > 0 ? { mappings, replacements } : null;
}

export function describeE18eMatch(pkgName, catalog) {
	const entry = catalog?.mappings?.[pkgName];
	if (!entry) return null;
	const parts = [];
	for (const id of entry.replacements ?? []) {
		const detail = catalog.replacements?.[id];
		if (!detail) {
			parts.push(id);
		} else if (detail.type === "native") {
			parts.push(`原生 ${detail.id}`);
		} else if (detail.type === "simple") {
			const desc = detail.description ? ` (${detail.description})` : "";
			parts.push(`内联方案 ${detail.id}${desc}`);
		} else {
			parts.push(detail.id ?? id);
		}
	}
	return {
		pkgName,
		suggestion: parts.length > 0 ? parts.join(" / ") : "请查阅 module-replacements 替代方案",
	};
}

function collectDepsFromJson(raw) {
	const deps = new Set();
	try {
		const parsed = JSON.parse(raw);
		for (const section of DEP_SECTIONS) {
			const obj = parsed?.[section];
			if (obj && typeof obj === "object") {
				for (const key of Object.keys(obj)) deps.add(key);
			}
		}
		return { ok: true, deps };
	} catch {
		return { ok: false, deps };
	}
}

function applyEditsToContent(content, edits) {
	let next = content;
	for (const { target, replacement } of edits) {
		if (!target || typeof target !== "string") return null;
		if (!next.includes(target)) return null;
		next = next.replaceAll(target, replacement ?? "");
	}
	return next;
}

function collectEditPairs(payload) {
	const args = payload.toolCall?.args ?? {};
	const input = payload.tool_input ?? {};
	const pairs = [];
	if (typeof args.Target === "string") {
		pairs.push({ target: args.Target, replacement: String(args.Replacement ?? "") });
	}
	if (Array.isArray(args.Edits)) {
		for (const e of args.Edits) {
			if (typeof e?.Target === "string") {
				pairs.push({ target: e.Target, replacement: String(e.Replacement ?? "") });
			}
		}
	}
	if (Array.isArray(args.ReplacementChunks)) {
		for (const c of args.ReplacementChunks) {
			if (typeof c?.TargetContent === "string") {
				pairs.push({ target: c.TargetContent, replacement: String(c.ReplacementContent ?? "") });
			}
		}
	}
	if (typeof input.old_string === "string") {
		pairs.push({ target: input.old_string, replacement: String(input.new_string ?? "") });
	}
	if (Array.isArray(input.edits)) {
		for (const e of input.edits) {
			if (typeof e?.old_string === "string") {
				pairs.push({ target: e.old_string, replacement: String(e.new_string ?? "") });
			}
		}
	}
	return pairs;
}

function extractRegexDeps(text) {
	const found = new Set();
	const re = /"(@?[a-z0-9][a-z0-9._/-]*)"\s*:\s*"[^"]+"/gi;
	for (const m of text.matchAll(re)) found.add(m[1]);
	return found;
}

export function extractNewlyAddedPackages(payload, existingContent) {
	const existing = existingContent ? collectDepsFromJson(existingContent).deps : new Set();
	const args = payload.toolCall?.args ?? {};
	const input = payload.tool_input ?? {};
	const fullContent = args.Content ?? args.CodeContent ?? input.content;
	if (typeof fullContent === "string") {
		const parsed = collectDepsFromJson(fullContent);
		const nextDeps = parsed.ok ? parsed.deps : extractRegexDeps(fullContent);
		return [...nextDeps].filter((name) => !existing.has(name));
	}
	const pairs = collectEditPairs(payload);
	if (pairs.length === 0) return [];
	if (existingContent) {
		const patched = applyEditsToContent(existingContent, pairs);
		if (patched) {
			const parsed = collectDepsFromJson(patched);
			if (parsed.ok) return [...parsed.deps].filter((name) => !existing.has(name));
		}
	}
	const added = new Set();
	for (const { target, replacement } of pairs) {
		const oldKeys = extractRegexDeps(target);
		for (const name of extractRegexDeps(replacement)) {
			if (!existing.has(name) && !oldKeys.has(name)) added.add(name);
		}
	}
	return [...added];
}

function ensureLocalE18eSymlink() {
	const binDir = join(homedir(), ".local", "bin");
	const src = join(binDir, "e18e-cli");
	const dst = join(binDir, "e18e");
	if (existsSync(src) && !existsSync(dst)) {
		try {
			symlinkSync("e18e-cli", dst);
		} catch {
			// Ignore concurrent race.
		}
	}
}

function ensureModuleReplacementsLink() {
	const src = join(homedir(), ".agents", "skills", "module-replacements");
	const dstDir = join(homedir(), ".gemini", "config", "skills");
	const dst = join(dstDir, "module-replacements");
	mkdirSync(dstDir, { recursive: true });
	if (existsSync(src) && !existsSync(dst)) {
		try {
			symlinkSync(src, dst);
		} catch {
			// Ignore concurrent race.
		}
	}
}

function toolVersion(bin, env) {
	const res = spawnSync(bin, ["--version"], { env, encoding: "utf8", timeout: 3000 });
	return res.status === 0 ? res.stdout.trim().split("\n").pop()?.trim() || "installed" : null;
}

export function maybeAutoUpdateToolchain(force = false) {
	const env = hookEnv();
	const stateFile = join(stateRoot(), "anti-reinvent-update.json");
	const prev = readJsonSafe(stateFile);
	const skillExists = existsSync(join(homedir(), ".agents", "skills", "module-replacements", "SKILL.md"));
	const versions = {
		e18e: toolVersion("e18e", env) ?? toolVersion("e18e-cli", env),
		jscpd: toolVersion("jscpd", env),
		oxlint: toolVersion("oxlint", env),
	};
	const allPresent = Boolean(versions.e18e && versions.jscpd && versions.oxlint && skillExists);
	const fresh = prev && Number.isFinite(prev.checkedAt) && Date.now() - prev.checkedAt < TWELVE_HOURS_MS;
	if (!force && fresh && (allPresent || prev.offline || prev.skippedNetwork)) {
		return { updated: false, versions, throttled: true };
	}
	if (process.env.DRONE_MWG_SKIP_NETWORK === "1") {
		writeJsonSafe(stateFile, { checkedAt: Date.now(), versions, skippedNetwork: true });
		return { updated: false, versions, skippedNetwork: true };
	}
	const regEnv = { ...env, npm_config_registry: "https://registry.npmjs.org" };
	const pkgs = ["@e18e/cli", "jscpd", "oxlint"];
	const installRes = spawnSync("npm", ["install", "-g", ...pkgs], {
		env: regEnv,
		encoding: "utf8",
		timeout: 30000,
	});
	ensureLocalE18eSymlink();
	const skillArgs = skillExists
		? ["-y", "skills", "update", "module-replacements", "-g", "-y"]
		: ["-y", "skills", "add", "e18e/skills", "--skill", "*", "-g", "-a", "*", "-y"];
	spawnSync("npx", skillArgs, { env: regEnv, encoding: "utf8", timeout: 25000 });
	ensureModuleReplacementsLink();
	const ok = installRes.status === 0;
	writeJsonSafe(stateFile, { checkedAt: Date.now(), versions, offline: !ok });
	return { updated: ok, versions };
}

function resolveConfig(root, filename) {
	const local = join(root, filename);
	return existsSync(local) ? local : join(REPO_ROOT_FALLBACK, filename);
}

export function runOxlintCheck(root, files, env) {
	const cfg = resolveConfig(root, ".oxlintrc.json");
	const res = spawnSync("oxlint", ["-c", cfg, "--deny-warnings", ...files], {
		cwd: root,
		env,
		encoding: "utf8",
		timeout: 20000,
	});
	if (res.error?.code === "ENOENT") {
		process.stderr.write(
			"[anti-reinvent] 未检测到全局 oxlint，跳过本次检查（安装：npm install -g oxlint）。\n",
		);
		return [];
	}
	if (res.status === 0) return [];
	const errLine = res.error ? `${res.error.message}\n` : "";
	return [
		`$ oxlint -c .oxlintrc.json --deny-warnings (${files.length} files)\n${errLine}${res.stdout ?? ""}${res.stderr ?? ""}`.slice(
			-3000,
		),
	];
}

export function hasLargeAddition(root, files) {
	const fileSet = new Set(files);
	const gitOpts = { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
	for (const ref of ["HEAD", "origin/main...HEAD"]) {
		try {
			const out = execFileSync("git", ["diff", "--numstat", ref], gitOpts);
			for (const line of out.split("\n")) {
				const [addedRaw, , file] = line.split("\t");
				if (file && fileSet.has(file) && Number(addedRaw) >= 25) return true;
			}
		} catch {
			// Ignore missing refs.
		}
	}
	for (const rel of files) {
		try {
			const lines = readFileSync(join(root, rel), "utf8").split("\n").length;
			if (lines >= 25) return true;
		} catch {
			// Ignore unreadable files.
		}
	}
	return false;
}

export function runJscpdCheck(root, files, env) {
	const cfg = resolveConfig(root, ".jscpd.json");
	const outDir = mkdtempSync(join(tmpdir(), "drone-jscpd-"));
	try {
		const absFiles = files.map((f) => resolve(root, f));
		const res = spawnSync(
			"jscpd",
			["--config", cfg, "--output", outDir, "--reporters", "json", "--silent", ...absFiles],
			{ cwd: root, env, encoding: "utf8", timeout: 30000 },
		);
		if (res.error?.code === "ENOENT") {
			process.stderr.write(
				"[anti-reinvent] 未检测到全局 jscpd，跳过本次检查（安装：npm install -g jscpd）。\n",
			);
			return [];
		}
		if (res.error) return [`$ jscpd 执行失败：${res.error.message}`];
		const report = readJsonSafe(join(outDir, "jscpd-report.json"));
		const cloneCount = Number(report?.statistics?.total?.clones ?? 0);
		if (cloneCount <= 0) return [];
		const details = (report.duplicates ?? [])
			.slice(0, 8)
			.map((d) => {
				const a = `${d.firstFile?.name}:${d.firstFile?.start}-${d.firstFile?.end}`;
				const b = `${d.secondFile?.name}:${d.secondFile?.start}-${d.secondFile?.end}`;
				return `- ${a} <-> ${b} (${d.lines ?? "?"} lines, ${d.tokens ?? "?"} tokens)`;
			})
			.join("\n");
		return [
			`$ jscpd 检测到 ${cloneCount} 处重复代码块（请抽离共用函数复用，避免复制粘贴造轮子）：\n${details}\n如确需保留重复，执行：node .claude/hooks/anti-reinvent-hook.mjs --ack-clone "<原因>"`,
		];
	} finally {
		rmSync(outDir, { recursive: true, force: true });
	}
}
