import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import type { VerifyCheckItem } from "./contracts.js";
import { extractSkillRelativeRefs, isPathInside, parseSkillDocument } from "./frontmatter.js";

const MAX_SKILL_BODY_BYTES = 2048;
const MAX_EXTENSION_LINES = 400;

const VALID_PI_EVENTS = new Set([
	"session_start",
	"session_shutdown",
	"session_before_compact",
	"session_compact",
	"session_before_switch",
	"session_switch",
	"session_before_fork",
	"session_fork",
	"session_before_tree",
	"session_tree",
	"before_agent_start",
	"agent_start",
	"agent_end",
	"agent_before_settle",
	"agent_settled",
	"turn_start",
	"turn_end",
	"tool_call",
	"tool_result",
	"context",
	"input",
	"model_select",
	"user_bash",
	"entry_appended",
]);

export async function verifySkillStatic(targetPath: string): Promise<VerifyCheckItem[]> {
	const checks: VerifyCheckItem[] = [];
	const resolved = resolve(targetPath);
	const skillFile = basename(resolved) === "SKILL.md" ? resolved : join(resolved, "SKILL.md");
	const skillDir = dirname(skillFile);

	if (!existsSync(skillFile)) {
		checks.push({ id: "skill-exists", status: "fail", message: `SKILL.md not found at ${skillFile}` });
		return checks;
	}
	checks.push({ id: "skill-exists", status: "pass", message: `Found ${skillFile}` });

	const raw = await readFile(skillFile, "utf8");
	const parsed = parseSkillDocument(raw);
	if (!parsed.hasFrontmatter || !parsed.name || !parsed.description) {
		checks.push({
			id: "skill-frontmatter",
			status: "fail",
			message: "YAML frontmatter must include non-empty name and description.",
		});
	} else {
		checks.push({
			id: "skill-frontmatter",
			status: "pass",
			message: `Valid frontmatter (name=${parsed.name})`,
		});
	}

	if (parsed.bodyBytes > MAX_SKILL_BODY_BYTES) {
		checks.push({
			id: "skill-body-size",
			status: "fail",
			message: `Progressive-disclosure body is ${parsed.bodyBytes} bytes (> ${MAX_SKILL_BODY_BYTES}); move details into references/*.md.`,
		});
	} else {
		checks.push({
			id: "skill-body-size",
			status: "pass",
			message: `Body size ${parsed.bodyBytes} bytes <= ${MAX_SKILL_BODY_BYTES} bytes`,
		});
	}

	const refs = extractSkillRelativeRefs(parsed.body);
	const missingRefs: string[] = [];
	const escapedRefs: string[] = [];
	for (const ref of refs) {
		const candidate = resolve(skillDir, ref);
		if (!isPathInside(skillDir, candidate)) {
			escapedRefs.push(ref);
		} else if (!existsSync(candidate)) {
			missingRefs.push(ref);
		}
	}
	if (escapedRefs.length > 0 || missingRefs.length > 0) {
		const parts: string[] = [];
		if (escapedRefs.length > 0) parts.push(`escaped: ${escapedRefs.join(", ")}`);
		if (missingRefs.length > 0) parts.push(`missing: ${missingRefs.join(", ")}`);
		checks.push({
			id: "skill-refs",
			status: "fail",
			message: `Invalid relative references (${parts.join("; ")})`,
		});
	} else {
		checks.push({
			id: "skill-refs",
			status: "pass",
			message: `Verified ${refs.length} relative reference(s)`,
		});
	}
	return checks;
}

export async function verifyPiExtensionStatic(targetPath: string): Promise<VerifyCheckItem[]> {
	const checks: VerifyCheckItem[] = [];
	const resolved = resolve(targetPath);
	if (!existsSync(resolved)) {
		checks.push({ id: "ext-exists", status: "fail", message: `Extension file not found: ${resolved}` });
		return checks;
	}
	if (!(await stat(resolved)).isFile()) {
		checks.push({ id: "ext-exists", status: "fail", message: `Extension target is not a file: ${resolved}` });
		return checks;
	}
	const raw = await readFile(resolved, "utf8");
	const lines = raw.split("\n").length - Number(raw.endsWith("\n"));

	const forbiddenMatch = /(?:from|import\s*\(|require\s*\()\s*["'](?:@drone\/|@gyoungwe\/plugin-api)/u.exec(
		raw,
	);
	if (forbiddenMatch) {
		checks.push({
			id: "ext-no-private-imports",
			status: "fail",
			message: `Forbidden host/legacy import detected: ${forbiddenMatch[0]}`,
		});
	} else {
		checks.push({
			id: "ext-no-private-imports",
			status: "pass",
			message: "Zero @drone/* or @gyoungwe/plugin-api imports",
		});
	}

	const hasDefaultFn = /export\s+default\s+(?:async\s+)?function\b|export\s+default\s*\(/u.test(raw);
	checks.push({
		id: "ext-default-export",
		status: hasDefaultFn ? "pass" : "fail",
		message: hasDefaultFn
			? "Default export extension function found"
			: "Missing `export default function (pi: ExtensionAPI)` entry.",
	});

	checks.push({
		id: "ext-line-limit",
		status: lines <= MAX_EXTENSION_LINES ? "pass" : "fail",
		message:
			lines <= MAX_EXTENSION_LINES
				? `Line count ${lines} <= ${MAX_EXTENSION_LINES}`
				: `Line count ${lines} exceeds ${MAX_EXTENSION_LINES}; split into smaller modules.`,
	});

	return checks;
}

function extractHookEventKeys(rawJson: unknown): string[] {
	if (!rawJson || typeof rawJson !== "object") return [];
	const record = rawJson as Record<string, unknown>;
	const hooks = record.hooks;
	if (!hooks || typeof hooks !== "object") return [];
	return Object.keys(hooks as Record<string, unknown>).sort();
}

export async function verifyHookStatic(targetPath: string): Promise<VerifyCheckItem[]> {
	const checks: VerifyCheckItem[] = [];
	const resolved = resolve(targetPath);
	if (!existsSync(resolved)) {
		checks.push({ id: "hook-exists", status: "fail", message: `Hook target not found: ${resolved}` });
		return checks;
	}
	const info = await stat(resolved);
	if (info.isFile() && /\.(?:ts|tsx|js|mjs|mts)$/u.test(resolved)) {
		const raw = await readFile(resolved, "utf8");
		const invalidEvents: string[] = [];
		let count = 0;
		for (const match of raw.matchAll(/\bpi\.on\(\s*["']([^"']+)["']/gu)) {
			const eventName = match[1];
			if (!eventName) continue;
			count += 1;
			if (!VALID_PI_EVENTS.has(eventName)) invalidEvents.push(eventName);
		}
		if (count === 0) {
			checks.push({ id: "hook-pi-events", status: "fail", message: "No pi.on(...) event listeners found." });
		} else if (invalidEvents.length > 0) {
			checks.push({
				id: "hook-pi-events",
				status: "fail",
				message: `Unknown Pi hook event(s): ${invalidEvents.join(", ")}`,
			});
		} else {
			checks.push({
				id: "hook-pi-events",
				status: "pass",
				message: `All ${count} pi.on(...) event name(s) are valid.`,
			});
		}
		return checks;
	}

	const repoRoot = info.isDirectory() ? resolved : resolve(dirname(resolved), "..");
	const agentsPath = join(repoRoot, ".agents", "hooks.json");
	const claudePath = join(repoRoot, ".claude", "settings.json");

	let agentsEvents: string[] | undefined;
	let claudeEvents: string[] | undefined;

	for (const [id, filePath] of [
		["hook-agents-json", agentsPath],
		["hook-claude-json", claudePath],
	] as const) {
		if (!existsSync(filePath)) {
			checks.push({ id, status: "fail", message: `Missing hook config: ${filePath}` });
			continue;
		}
		try {
			const parsed = JSON.parse(await readFile(filePath, "utf8")) as unknown;
			const keys = extractHookEventKeys(parsed);
			if (id === "hook-agents-json") agentsEvents = keys;
			else claudeEvents = keys;
			checks.push({ id, status: "pass", message: `Valid JSON (${keys.length} hook event(s))` });
		} catch (error) {
			checks.push({
				id,
				status: "fail",
				message: `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
			});
		}
	}

	if (agentsEvents && claudeEvents) {
		const symmetric =
			agentsEvents.length === claudeEvents.length &&
			agentsEvents.every((evt, index) => evt === claudeEvents[index]);
		checks.push({
			id: "hook-symmetry",
			status: symmetric ? "pass" : "fail",
			message: symmetric
				? `Dual-engine hook events match (${agentsEvents.join(", ") || "none"})`
				: `Event mismatch: .agents=[${agentsEvents.join(", ")}] vs .claude=[${claudeEvents.join(", ")}]`,
		});
	}
	return checks;
}

export async function verifyWebUiStatic(targetPath: string): Promise<VerifyCheckItem[]> {
	const checks: VerifyCheckItem[] = [];
	const resolved = resolve(targetPath);
	if (!existsSync(resolved)) {
		checks.push({ id: "webui-exists", status: "fail", message: `Web UI file not found: ${resolved}` });
		return checks;
	}
	if (!(await stat(resolved)).isFile()) {
		checks.push({ id: "webui-exists", status: "fail", message: `Web UI target is not a file: ${resolved}` });
		return checks;
	}
	const raw = await readFile(resolved, "utf8");

	const forbiddenPatterns: Array<{ label: string; regex: RegExp }> = [
		{ label: "@gyoungwe/plugin-api", regex: /@gyoungwe\/plugin-api/u },
		{ label: "window.DroneUI", regex: /window\.DroneUI/u },
		{ label: "127.0.0.1 loopback URL", regex: /127\.0\.0\.1/u },
	];
	const hits = forbiddenPatterns.filter((item) => item.regex.test(raw)).map((item) => item.label);
	checks.push({
		id: "webui-no-legacy-host",
		status: hits.length === 0 ? "pass" : "fail",
		message:
			hits.length === 0
				? "Zero @gyoungwe/plugin-api, window.DroneUI, or 127.0.0.1 loopback references"
				: `Forbidden legacy/loopback reference(s): ${hits.join(", ")}`,
	});

	const hasEnterKeyHandler = /(?:onKeyDown|keydown)/u.test(raw) && /(?:===|==)\s*["']Enter["']/u.test(raw);
	const hasImeGuard = /\bisComposing\b/u.test(raw);
	if (hasEnterKeyHandler && !hasImeGuard) {
		checks.push({
			id: "webui-ime-enter-guard",
			status: "fail",
			message: 'Found keydown/onKeyDown checking "Enter" without an isComposing IME composition guard.',
		});
	} else {
		checks.push({
			id: "webui-ime-enter-guard",
			status: "pass",
			message: hasEnterKeyHandler
				? "Enter key handler includes isComposing IME guard"
				: "No unguarded Enter keydown handler",
		});
	}
	return checks;
}
