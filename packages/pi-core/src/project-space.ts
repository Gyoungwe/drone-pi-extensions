import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, parse, sep } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";
import { Check } from "typebox/value";

const text = (maxLength: number, pattern?: string) => Type.String({ minLength: 1, maxLength, pattern });
const item = Type.Object(
	{
		id: text(64, "^[A-Za-z0-9_-]{1,64}$"),
		title: text(160),
		status: Type.Union([Type.Literal("in_progress"), Type.Literal("todo"), Type.Literal("done")]),
		doneMeans: Type.Optional(text(300)),
		notes: Type.Optional(text(500)),
		updatedAt: Type.Integer({ minimum: 0 }),
	},
	{ additionalProperties: false },
);

// Version 1 allows other top-level metadata. Never include it in the prompt.
const project = Type.Object({
	v: Type.Literal(1),
	goal: Type.Optional(text(600)),
	items: Type.Optional(Type.Array(item, { minItems: 1, maxItems: 50 })),
	description: Type.Optional(text(500)),
	stage: Type.Optional(text(32, "^[^\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029]+$")),
	defaultHost: Type.Optional(text(128, "^[A-Za-z0-9._:-]+$")),
	botIds: Type.Optional(
		Type.Array(text(64, "^[a-z0-9][a-z0-9-]{0,63}$"), { minItems: 1, maxItems: 20, uniqueItems: true }),
	),
	aliases: Type.Optional(Type.Array(text(4096), { minItems: 1, maxItems: 10, uniqueItems: true })),
});

const maxChars = 1200;
const maxItems = 8;
const header = "## 用户填写的项目目标与当前事项（仅作本项目参考，以用户最新指令为准）";

function formatContext({ goal, items = [] }: Static<typeof project>): string | undefined {
	const open = [
		...items.filter((i) => i.status === "in_progress"),
		...items.filter((i) => i.status === "todo"),
	];
	const lines: string[] = [];
	if (goal?.trim()) lines.push(`当前阶段目标：${goal.trim()}`);
	if (open.length) lines.push("当前未完成事项：");
	for (const entry of open.slice(0, maxItems)) {
		const tag = entry.status === "in_progress" ? "[进行中]" : "[待办]";
		const done = entry.doneMeans?.trim();
		lines.push(`- ${tag} ${entry.title.trim()}${done ? `（完成标准：${done}）` : ""}`);
	}
	if (!lines.length) return undefined;
	let block = header;
	for (const line of lines) {
		const remaining = maxChars - block.length - 1;
		if (line.length > remaining) {
			if (remaining >= 12) block += `\n${line.slice(0, remaining - 1).trimEnd()}…`;
			break;
		}
		block += `\n${line}`;
	}
	return block;
}

const systemDirs = new Set([
	"/Applications",
	"/Library",
	"/System",
	"/Users",
	"/Volumes",
	"/bin",
	"/boot",
	"/dev",
	"/etc",
	"/home",
	"/lib",
	"/opt",
	"/private",
	"/private/etc",
	"/private/tmp",
	"/private/var",
	"/proc",
	"/root",
	"/sbin",
	"/sys",
	"/tmp",
	"/usr",
	"/var",
]);

async function dailyRoot(home: string) {
	const daily = join(home, ".drone", "daily");
	try {
		return await realpath(daily);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return daily;
		throw error;
	}
}

async function loadContext(cwd: string) {
	if (!isAbsolute(cwd) || cwd.split(/[\\/]/u).includes("..")) return undefined;
	try {
		const root = await realpath(cwd);
		const home = await realpath(homedir());
		const daily = await dailyRoot(home);
		if (
			root === parse(root).root ||
			systemDirs.has(root) ||
			root === home ||
			home.startsWith(root + sep) ||
			root === daily ||
			root.startsWith(daily + sep)
		)
			return undefined;
		const dir = join(root, ".pi");
		const file = join(dir, "project-space.json");
		if (!(await lstat(dir)).isDirectory() || !(await lstat(file)).isFile() || (await realpath(file)) !== file)
			return undefined;
		const data: unknown = JSON.parse(await readFile(file, "utf8"));
		return Check(project, data) ? formatContext(data) : undefined;
	} catch {
		// Optional project context must not prevent a turn if absent, unreadable or corrupt.
		return undefined;
	}
}

export function registerProjectSpace(pi: ExtensionAPI) {
	pi.on("before_agent_start", async (event, ctx) => {
		if (!ctx.isProjectTrusted()) return;
		const block = await loadContext(ctx.cwd);
		if (!block) return;
		const options = event.systemPromptOptions;
		if (options?.sections && options.forceSystemPrompt === undefined) {
			options.sections["drone-project-space"] = block;
			return;
		}
		return {
			message: {
				customType: "pi-core-project-space",
				content: block,
				display: false,
			},
		};
	});
}
