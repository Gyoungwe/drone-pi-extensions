#!/usr/bin/env node
/**
 * Dual-engine lifecycle hook (Antigravity `.agents/hooks.json` + Claude Code `.claude/settings.json`)
 * for anti-reinventing-the-wheel guardrails:
 *   1. SessionStart: throttled (12h) silent check/update of @e18e/cli, jscpd, oxlint & e18e/skills.
 *   2. PreToolUse: blocks adding e18e-replaceable packages to package.json unless acknowledged.
 *   3. Stop: runs oxlint (modern JS/Node built-ins) & jscpd (clone detection) on changed source files.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { isMainModule } from "../../scripts/is-main-module.mjs";
import {
	describeE18eMatch,
	extractNewlyAddedPackages,
	hasLargeAddition,
	isSourceTargetFile,
	loadE18eCatalog,
	maybeAutoUpdateToolchain,
	runJscpdCheck,
	runOxlintCheck,
} from "./anti-reinvent-support.mjs";
import {
	canonicalizeNearest,
	dispatchHookMain,
	emitDecision,
	extractToolPath,
	hookEnv,
	listChangedRepoFiles,
	readJsonSafe,
	resolveWorktreeContext,
	stateRoot,
	TWELVE_HOURS_MS,
	writeJsonSafe,
} from "./hook-runtime.mjs";

const REPO_FALLBACK = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function receiptPath(root) {
	const digest = createHash("sha256").update(canonicalizeNearest(root)).digest("hex").slice(0, 16);
	return join(stateRoot(), "anti-reinvent-receipts", `${digest}.json`);
}

function loadReceipt(ctx) {
	const saved = readJsonSafe(receiptPath(ctx.root));
	const sameBranch = !saved?.branch || !ctx.branch || saved.branch === ctx.branch;
	if (saved && sameBranch && Date.now() - Number(saved.updatedAt) < TWELVE_HOURS_MS) {
		return { ackedDeps: {}, cloneAck: null, ...saved };
	}
	return {
		worktreeRoot: ctx.root,
		branch: ctx.branch,
		updatedAt: Date.now(),
		ackedDeps: {},
		cloneAck: null,
	};
}

function saveReceipt(ctx, receipt) {
	const next = {
		...receipt,
		worktreeRoot: ctx.root,
		branch: ctx.branch,
		updatedAt: Date.now(),
	};
	writeJsonSafe(receiptPath(ctx.root), next);
	return next;
}

function handlePreToolUse(engine, ctx, payload) {
	const baseDir = payload.cwd ? resolve(payload.cwd) : ctx.root;
	const rawPath = extractToolPath(payload);
	if (!rawPath) return emitDecision(engine, "PreToolUse", { block: false });
	const absPath = canonicalizeNearest(resolve(baseDir, rawPath));
	const relPath = relative(ctx.root, absPath).replaceAll("\\", "/");
	if (basename(absPath) !== "package.json") {
		return emitDecision(engine, "PreToolUse", { block: false });
	}
	const catalog = loadE18eCatalog();
	if (!catalog) return emitDecision(engine, "PreToolUse", { block: false });
	const existing = existsSync(absPath) ? readFileSync(absPath, "utf8") : "";
	const addedPkgs = extractNewlyAddedPackages(payload, existing);
	if (addedPkgs.length === 0) return emitDecision(engine, "PreToolUse", { block: false });
	const receipt = loadReceipt(ctx);
	const hits = addedPkgs
		.filter((pkg) => !receipt.ackedDeps?.[pkg])
		.map((pkg) => describeE18eMatch(pkg, catalog))
		.filter(Boolean);
	if (hits.length === 0) return emitDecision(engine, "PreToolUse", { block: false });
	const lines = hits.map((h) => `- ${h.pkgName} → ${h.suggestion}`);
	const firstPkg = hits[0].pkgName;
	return emitDecision(engine, "PreToolUse", {
		block: true,
		reason: `[Anti-Reinvent Dep Gate] 检测到向 ${relPath} 新增可被原生或更轻量方案替代的依赖（e18e module-replacements）：\n${lines.join("\n")}\n请优先改用原生 API 或推荐轻量替代；若确需引入，先执行：\n  node .claude/hooks/anti-reinvent-hook.mjs --ack-dep "${firstPkg}:<原因>"`,
	});
}

function handleStop(engine, ctx, payload) {
	if (
		payload.continuationActive ||
		payload.stop_hook_active ||
		payload.error ||
		(payload.terminationReason && payload.terminationReason !== "NO_TOOL_CALL") ||
		process.env.DRONE_GUARD_SKIP_STOP_VERIFY === "1"
	) {
		return emitDecision(engine, "Stop", { block: false });
	}
	const sourceFiles = listChangedRepoFiles(ctx.root).filter((f) => isSourceTargetFile(f));
	if (sourceFiles.length === 0) return emitDecision(engine, "Stop", { block: false });
	const env = hookEnv();
	const failures = [...runOxlintCheck(ctx.root, sourceFiles, env)];
	const receipt = loadReceipt(ctx);
	if (!receipt.cloneAck && (sourceFiles.length >= 2 || hasLargeAddition(ctx.root, sourceFiles))) {
		failures.push(...runJscpdCheck(ctx.root, sourceFiles, env));
	}
	if (failures.length > 0) {
		return emitDecision(engine, "Stop", {
			block: true,
			reason: `[Anti-Reinvent Stop Gate] 检测到可复用原生能力或重复代码块，请清理后再结束本轮：\n\n${failures.join("\n\n")}`,
		});
	}
	return emitDecision(engine, "Stop", { block: false });
}

function handleHookInvocation(engine, event, payload) {
	const ctx = resolveWorktreeContext(payload.cwd, REPO_FALLBACK);
	if (event === "SessionStart") {
		const up = maybeAutoUpdateToolchain(false);
		const notice = up.updated
			? "[anti-reinvent] 已同步全局工具链（@e18e/cli, jscpd, oxlint, module-replacements）。"
			: "";
		return emitDecision(engine, event, { block: false, notice });
	}
	if (event === "PreToolUse") return handlePreToolUse(engine, ctx, payload);
	if (event === "Stop") return handleStop(engine, ctx, payload);
	return emitDecision(engine, event, { block: false });
}

function runCliCommand(values) {
	const ctx = resolveWorktreeContext(
		typeof values.cwd === "string" ? values.cwd : process.cwd(),
		REPO_FALLBACK,
	);
	if (values["auto-update"]) {
		console.log(JSON.stringify(maybeAutoUpdateToolchain(Boolean(values.force))));
		return true;
	}
	if (typeof values["ack-dep"] === "string" && values["ack-dep"].trim()) {
		const raw = values["ack-dep"].trim();
		const sep = raw.indexOf(":");
		const pkg = (sep >= 0 ? raw.slice(0, sep) : raw).trim();
		const reason = (sep >= 0 ? raw.slice(sep + 1) : "").trim() || "explicit-ack";
		const receipt = loadReceipt(ctx);
		receipt.ackedDeps = { ...receipt.ackedDeps, [pkg]: reason };
		console.log(JSON.stringify(saveReceipt(ctx, receipt)));
		return true;
	}
	if (values["ack-clone"] !== undefined) {
		const reason = typeof values["ack-clone"] === "string" ? values["ack-clone"].trim() : "";
		const receipt = loadReceipt(ctx);
		receipt.cloneAck = reason || "explicit-clone-ack";
		console.log(JSON.stringify(saveReceipt(ctx, receipt)));
		return true;
	}
	if (values.status) {
		const update = readJsonSafe(join(stateRoot(), "anti-reinvent-update.json"));
		console.log(JSON.stringify({ receipt: loadReceipt(ctx), update }));
		return true;
	}
	return false;
}

if (isMainModule(import.meta.url)) {
	dispatchHookMain(
		{ "ack-dep": { type: "string" }, "ack-clone": { type: "string" } },
		runCliCommand,
		handleHookInvocation,
	);
}
