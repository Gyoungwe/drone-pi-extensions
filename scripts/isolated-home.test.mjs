import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

const root = resolve(import.meta.dirname, "..");
const SETUP = "scripts/test-isolated-home.mjs";

test("runs with a temporary HOME and agentDir, never the real ~/.pi", () => {
	const realPi = join(userInfo().homedir, ".pi");
	assert.notEqual(homedir(), userInfo().homedir);
	assert.ok(relative(realPi, getAgentDir()).startsWith(".."), getAgentDir());
});

test("every package test runner loads the isolated home", () => {
	const rootScripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
	assert.match(rootScripts["test:scripts"], new RegExp(`node --import \\./${SETUP} --test `));
	for (const name of readdirSync(join(root, "packages"))) {
		const dir = join(root, "packages", name);
		const test = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).scripts?.test ?? "";
		for (const call of test.match(/node [^&]*--test\b/g) ?? [])
			assert.match(call, new RegExp(`--import \\.\\./\\.\\./${SETUP} --test$`), `${name}: ${call}`);
		if (!/\bvitest\b/.test(test)) continue;
		const config = ["vitest.config.ts", "vitest.config.mjs"].map((file) => join(dir, file)).find(existsSync);
		assert.ok(config, `${name} runs vitest without a config`);
		assert.ok(readFileSync(config, "utf8").includes(`setupFiles: ["../../${SETUP}"]`), `${name}: ${config}`);
	}
});
