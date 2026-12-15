import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { executable } from "../src/agy.provider.js";
import { agyEnvironment } from "../src/agy-launch.js";

const roots: string[] = [];
afterEach(async () => {
	for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true });
});

const WIN_ALLOWED_ENV: NodeJS.ProcessEnv = {
	Path: "C:\\Windows\\System32;C:\\Users\\alice\\AppData\\Local\\agy\\bin",
	SystemRoot: "C:\\Windows",
	WinDir: "C:\\Windows",
	Temp: "C:\\Users\\alice\\AppData\\Local\\Temp",
	Tmp: "C:\\Users\\alice\\AppData\\Local\\Temp",
	AppData: "C:\\Users\\alice\\AppData\\Roaming",
	LocalAppData: "C:\\Users\\alice\\AppData\\Local",
	ComSpec: "C:\\Windows\\System32\\cmd.exe",
	PathExt: ".COM;.EXE;.BAT;.CMD",
	OS: "Windows_NT",
	UserName: "alice",
	ProgramData: "C:\\ProgramData",
	HomeDrive: "C:",
	HomePath: "\\Users\\alice",
	UserProfile: "C:\\Users\\alice",
	HTTP_PROXY: "http://127.0.0.1:7890",
	HTTPS_PROXY: "http://127.0.0.1:7890",
	ALL_PROXY: "socks5://127.0.0.1:7891",
	NO_PROXY: "localhost,127.0.0.1",
	LC_ALL: "en_US.UTF-8",
};

const FORBIDDEN_ENV: NodeJS.ProcessEnv = {
	OPENAI_API_KEY: "sk-secret",
	GITHUB_TOKEN: "ghp_secret",
	SECRET_FOO: "top-secret",
	DB_PASSWORD: "pw",
	AWS_CREDENTIAL: "cred",
	LC_INSPECT: "deny",
	LC_API_KEY: "deny",
	LC_ınspeCt: "deny",
	LC_credentıal: "deny",
	NODE_OPTIONS: "--inspect",
	DRONE_PRIVATE: "deny",
};

it("preserves mixed-case Windows system and proxy vars while stripping secrets", () => {
	const out = agyEnvironment({ ...WIN_ALLOWED_ENV, ...FORBIDDEN_ENV });
	expect(out).toMatchObject({ ...WIN_ALLOWED_ENV, AGY_CLI_DISABLE_AUTO_UPDATE: "1" });
	for (const key of Object.keys(FORBIDDEN_ENV)) expect(out[key]).toBeUndefined();
});

it("writes both HOME and USERPROFILE in profile mode without case-duplicate key collisions", () => {
	const out = agyEnvironment(
		{
			Path: "C:\\old",
			PATH: "C:\\new",
			Home: "C:\\Users\\real",
			UserProfile: "C:\\Users\\real",
			Gemini_Home: "C:\\Users\\real\\.gemini",
			Antigravity_App_Data_Dir: "C:\\Users\\real\\appdata",
			LocalAppData: "C:\\Users\\real\\AppData\\Local",
			OPENAI_API_KEY: "sk-leak",
		},
		{
			home: "C:\\Drone\\agy-profile",
			geminiDir: "C:\\Drone\\agy-profile\\.gemini",
			appDataDir: "C:\\Drone\\agy-profile\\appdata",
		},
	);
	expect(out).toMatchObject({
		PATH: "C:\\new",
		HOME: "C:\\Drone\\agy-profile",
		USERPROFILE: "C:\\Drone\\agy-profile",
		GEMINI_HOME: "C:\\Drone\\agy-profile\\.gemini",
		ANTIGRAVITY_APP_DATA_DIR: "C:\\Drone\\agy-profile\\appdata",
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		LocalAppData: "C:\\Users\\real\\AppData\\Local",
	});
	expect(out.OPENAI_API_KEY).toBeUndefined();
	const keysByUpper = new Map<string, string[]>();
	for (const key of Object.keys(out)) {
		const upper = key.toUpperCase();
		keysByUpper.set(upper, [...(keysByUpper.get(upper) ?? []), key]);
	}
	expect(keysByUpper.get("PATH")).toEqual(["PATH"]);
	expect(keysByUpper.get("HOME")).toEqual(["HOME"]);
	expect(keysByUpper.get("USERPROFILE")).toEqual(["USERPROFILE"]);
	expect(keysByUpper.get("GEMINI_HOME")).toEqual(["GEMINI_HOME"]);
	expect(keysByUpper.get("ANTIGRAVITY_APP_DATA_DIR")).toEqual(["ANTIGRAVITY_APP_DATA_DIR"]);
});

it("finds agy.exe via mixed-case Path with empty segments, quotes, and blank AGY_BIN on win32", async () => {
	const dir = await mkdtemp(join(tmpdir(), "win-agy-path-"));
	roots.push(dir);
	const exe = join(dir, "agy.exe");
	await writeFile(exe, "#!/bin/sh\n", { mode: 0o700 });
	expect(await executable({ Path: `;;${dir}; ` }, "win32")).toBe(exe);
	expect(await executable({ AGY_BIN: "   ", Path: `;"${dir}";""` }, "win32")).toBe(exe);
});

it("finds agy.exe in official LOCALAPPDATA\\agy\\bin\\agy.exe and rejects traversal or directories", async () => {
	const localAppData = await mkdtemp(join(tmpdir(), "win-agy-local-"));
	roots.push(localAppData);
	const binDir = join(localAppData, "agy", "bin");
	await mkdir(binDir, { recursive: true });
	const exe = join(binDir, "agy.exe");
	await writeFile(exe, "#!/bin/sh\n", { mode: 0o700 });
	expect(await executable({ Path: "", LocalAppData: localAppData }, "win32")).toBe(exe);

	const nested = join(localAppData, "nested");
	await mkdir(nested, { recursive: true });
	expect(await executable({ Path: "", LocalAppData: `${nested}/..` }, "win32")).toBeUndefined();

	const dirTrap = await mkdtemp(join(tmpdir(), "win-agy-dir-"));
	roots.push(dirTrap);
	await mkdir(join(dirTrap, "agy.exe"), { recursive: true });
	expect(await executable({ Path: `${dirTrap};${binDir}` }, "win32")).toBe(exe);
});

it("passes windowsHide: true on win32 in all agy spawn call sites", async () => {
	const srcDir = join(import.meta.dirname, "..", "src");
	for (const file of ["agy.provider.ts", "agy-acp.ts", "agy-stream.ts"]) {
		const source = await readFile(join(srcDir, file), "utf8");
		const spawnCalls = source.match(/\bspawn\([\s\S]*?\)\s*[;),]/gu) ?? [];
		expect(spawnCalls.length, `${file} should contain spawn call`).toBeGreaterThan(0);
		for (const call of spawnCalls) {
			expect(call, `${file} spawn call must set windowsHide on win32`).toMatch(
				/process\.platform\s*===\s*"win32"\s*\?\s*\{\s*windowsHide:\s*true\s*\}/u,
			);
		}
	}
});
