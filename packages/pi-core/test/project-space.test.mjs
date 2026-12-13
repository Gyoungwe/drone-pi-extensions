import { mkdir, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import piCore from "../src/index.ts";
import { memoryHost, tempDir } from "./memory-helpers.mjs";

const header = "## 用户填写的项目目标与当前事项（仅作本项目参考，以用户最新指令为准）";
const item = { id: "a", title: "排期", status: "todo", updatedAt: 1 };

async function setup() {
	const host = await memoryHost();
	piCore({ ...host.pi, registerCommand: () => undefined });
	const dir = join(host.project, ".pi");
	const file = join(dir, "project-space.json");
	const save = (meta) => writeFile(file, JSON.stringify({ v: 1, ...meta }));
	async function run(trusted = true, options = { sections: {} }) {
		const event = { type: "before_agent_start", systemPrompt: "base", systemPromptOptions: options };
		let messageContent;
		for (const handler of host.handlers.get(event.type)) {
			const res = await handler(event, { ...host.ctx, isProjectTrusted: () => trusted });
			expect(res?.systemPrompt).toBeUndefined();
			if (res?.message?.customType === "pi-core-project-space") messageContent = res.message.content;
		}
		return options.sections?.["drone-project-space"] ?? messageContent ?? event.systemPrompt;
	}
	return { dir, file, save, run };
}

test("only trusted turns see the current goal and ordered open work, even without a roster", async () => {
	const { dir, run, save } = await setup();
	await mkdir(dir);
	await save({
		goal: " 归档 ",
		items: [
			item,
			{ ...item, status: "done" },
			{ ...item, status: "in_progress", title: " 整理 ", doneMeans: " 齐全 " },
		],
	});
	expect(await run(false)).toBe("base");
	expect(await run()).toBe(
		[
			header,
			"当前阶段目标：归档",
			"当前未完成事项：",
			"- [进行中] 整理（完成标准：齐全）",
			"- [待办] 排期",
		].join("\n"),
	);
	await save({ goal: "校对" });
	expect(await run(true, {})).toBe(`${header}\n当前阶段目标：校对`);
	const forcedOptions = { sections: {}, forceSystemPrompt: "base" };
	expect(await run(true, forcedOptions)).toBe(`${header}\n当前阶段目标：校对`);
	expect(forcedOptions.sections["drone-project-space"]).toBeUndefined();
	expect(await run()).toBe(`${header}\n当前阶段目标：校对`);
});

test("caps at eight open items and clips the last line after the goal", async () => {
	const { dir, run, save } = await setup();
	await mkdir(dir);
	await save({ items: Array(10).fill(item) });
	expect((await run()).match(/待办/g)).toHaveLength(8);
	await save({ goal: "目".repeat(600), items: Array(8).fill({ ...item, title: "项".repeat(160) }) });
	const block = await run();
	expect(block).toHaveLength(1200);
	expect(block).toContain("目".repeat(600));
	expect(block.endsWith("…")).toBe(true);
});

test("missing, malformed, empty and invalid project files do not contribute context", async () => {
	const { dir, file, run, save } = await setup();
	expect(await run()).toBe("base");
	await mkdir(dir);
	await writeFile(file, "{");
	expect(await run()).toBe("base");
	for (const meta of [
		{ v: 2 },
		{ items: [{}] },
		{ goal: "x".repeat(601) },
		{ items: [{ ...item, status: "done" }], goal: " " },
	]) {
		await save({ goal: "omit", ...meta });
		expect(await run()).toBe("base");
	}
});

test("keeps a relocated daily workspace out of project context", async () => {
	const { dir, run, save } = await setup();
	await mkdir(dir);
	await save({ goal: "omit" });
	const parent = join(homedir(), ".drone");
	await mkdir(parent, { recursive: true });
	const daily = join(parent, "daily");
	await symlink(join(dir, ".."), daily, "junction");
	try {
		expect(await run()).toBe("base");
	} finally {
		await unlink(daily);
	}
});

test.each(["directory", "file"])("rejects a symlinked %s", async (kind) => {
	const { dir, file, run } = await setup();
	const outside = await tempDir();
	const target = join(outside, "project-space.json");
	await writeFile(target, JSON.stringify({ v: 1, goal: "omit" }));
	if (kind === "directory") await symlink(outside, dir, "junction");
	else {
		await mkdir(dir);
		await symlink(target, file);
	}
	expect(await run()).toBe("base");
});
