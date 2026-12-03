import { afterEach, expect } from "vitest";
import { useLanguageSettings } from "../../src/task-runtime/host-language.ts";
import { createTaskWorkbench } from "./fixture.mjs";
import { it } from "./scoped-test.mjs";

// 宿主拦截文案进入工具卡片：中文界面先给中文说明，英文契约原文保留（模型与 process-lanes 依赖它）。
const NAMES = ["PI_CORE_REPLY_LANGUAGE", "DRONE_REPLY_LANGUAGE"];
const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
afterEach(() => {
	for (const name of NAMES)
		if (saved[name] === undefined) delete process.env[name];
		else process.env[name] = saved[name];
	useLanguageSettings(() => undefined);
});

function blockedReason() {
	const j = createTaskWorkbench();
	j.attach("scope-host-language");
	return j.guard({ toolName: "bash", input: { command: "ls" } });
}

it.each([
	["PI_CORE_REPLY_LANGUAGE", () => (process.env.PI_CORE_REPLY_LANGUAGE = "zh")],
	[
		"the pi-core.replyLanguage setting",
		() => useLanguageSettings(() => ({ "pi-core": { replyLanguage: "zh-CN" } })),
	],
	["the 0.x DRONE_REPLY_LANGUAGE (until 2.0)", () => (process.env.DRONE_REPLY_LANGUAGE = "zh")],
])("unauthorized-task block is bilingual for the Chinese UI via %s", (_label, configure) => {
	for (const name of NAMES) delete process.env[name];
	configure();
	const result = blockedReason();
	expect(result).toMatchObject({ block: true });
	const [zh, en] = result.reason.split("\n");
	expect(zh).toMatch(/^还没有获批的任务方案：.*task_plan.*弹窗中批准/);
	expect(en).toMatch(/^No approved task plan exists yet\./);
});

it("stays English-only otherwise; the new name wins over the old one", () => {
	for (const name of NAMES) delete process.env[name];
	expect(blockedReason().reason).toMatch(/^No approved task plan exists yet\./);
	process.env.PI_CORE_REPLY_LANGUAGE = "en";
	process.env.DRONE_REPLY_LANGUAGE = "zh";
	expect(blockedReason().reason).not.toMatch(/[一-鿿]/);
});
