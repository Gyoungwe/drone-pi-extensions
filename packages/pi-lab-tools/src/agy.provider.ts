import { spawn } from "node:child_process";
import { access, constants, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { agyEnvironment, type Profile } from "./agy-launch.js";
import { agyStream } from "./agy-stream.js";

function readEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const target = name.toUpperCase();
	let found: string | undefined;
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && key.toUpperCase() === target) found = value;
	}
	return found ?? env[name];
}

function cleanPathEntry(value: string | undefined, isWin: boolean): string {
	const trimmed = value?.trim() ?? "";
	if (!trimmed) return "";
	return isWin ? trimmed.replace(/^"+|"+$/gu, "").trim() : trimmed;
}

function hasTraversalSegment(path: string): boolean {
	return /(?:^|[\\/])\.\.(?:$|[\\/])/u.test(path);
}

export async function executable(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform) {
	const isWin = platform === "win32";
	const file = isWin ? "agy.exe" : "agy";
	const sep = isWin ? ";" : delimiter;
	const agyBin = cleanPathEntry(readEnv(env, "AGY_BIN"), isWin);
	const pathEnv = readEnv(env, "PATH") ?? "";
	const localAppData = isWin ? cleanPathEntry(readEnv(env, "LOCALAPPDATA"), true) : "";
	const localCandidate =
		localAppData && isAbsolute(localAppData) && !hasTraversalSegment(localAppData)
			? [join(localAppData, "agy", "bin", file)]
			: [];
	const candidates = agyBin
		? [agyBin]
		: [
				...pathEnv
					.split(sep)
					.map((dir) => cleanPathEntry(dir, isWin))
					.filter(Boolean)
					.map((dir) => join(dir, file)),
				...localCandidate,
				join(homedir(), ".local", "bin", file),
			];
	for (const path of candidates) {
		if (!isAbsolute(path)) continue;
		const isExecutableFile = await stat(path)
			.then((info) =>
				info.isFile()
					? access(path, constants.X_OK).then(
							() => true,
							() => false,
						)
					: false,
			)
			.catch(() => false);
		if (isExecutableFile) return path;
	}
	return undefined;
}

async function query(path: string, args: string[], env: NodeJS.ProcessEnv, timeout: number) {
	return await new Promise<{ stdout: string; stderr: string }>((resolve) => {
		const child = spawn(path, args, {
			env,
			stdio: ["ignore", "pipe", "pipe"],
			...(process.platform === "win32" ? { windowsHide: true } : {}),
		});
		let stdout = "";
		let stderr = "";
		let done = false;
		const finish = (ok: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(ok ? { stdout: stdout.trim(), stderr: stderr.trim() } : { stdout: "", stderr: "" });
		};
		const timer = setTimeout(() => {
			child.kill();
			finish(false);
		}, timeout);
		timer.unref();
		child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", () => finish(false));
		child.on("close", (code) => finish(code === 0));
	});
}

function model(id: string, name: string, supportsImage: boolean) {
	return {
		id,
		name,
		input: supportsImage ? (["text", "image"] as ("text" | "image")[]) : (["text"] as ("text" | "image")[]),
		reasoning: true,
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
	};
}

type OAuth = NonNullable<ProviderConfig["oauth"]>;
export async function agyConfig(env: NodeJS.ProcessEnv, profile?: Profile, login?: OAuth["login"]) {
	const bin = await executable(env);
	const childEnv = agyEnvironment(env, profile);
	const [verRes, acpHelp] = bin
		? await Promise.all([
				query(bin, ["--version"], childEnv, 5000),
				query(bin, ["acp", "--help"], childEnv, 5000),
			])
		: [
				{ stdout: "", stderr: "" },
				{ stdout: "", stderr: "" },
			];
	const version = verRes.stdout;
	const match = /(\d+)\.(\d+)\.(\d+)/u.exec(version);
	const supported =
		match &&
		(Number(match[1]) > 1 ||
			(Number(match[1]) === 1 &&
				(Number(match[2]) > 3 || (Number(match[2]) === 3 && Number(match[3]) >= 5))));
	const issue = !bin ? "未安装 agy" : !supported ? "请升级 agy 至 1.3.5 或更高版本" : "";
	const supportsAcp =
		!issue && /--stdio|Agent Client Protocol/iu.test(`${acpHelp.stdout}\n${acpHelp.stderr}`);
	async function catalog() {
		if (!bin || issue) return [];
		const rows = (await query(bin, ["models"], childEnv, 12000)).stdout.split("\n").flatMap((row) => {
			const [id, name] = row.split("\t");
			return id && /^[\w./:-]+$/u.test(id) && name ? [model(id, name.trim(), supportsAcp)] : [];
		});
		return rows.length ? rows : [model("default", "Antigravity · agy 默认模型", supportsAcp)];
	}
	const models = await catalog();
	return {
		name: issue ? `Antigravity · 不可用（${issue}）` : `Antigravity · agy ${match?.[0]}`,
		api: "agy-stream",
		baseUrl: "https://antigravity.google",
		...(!issue && !profile ? { apiKey: "agy-local" } : {}),
		oauth: {
			name: "Antigravity",
			isSubscription: true,
			login:
				(!issue && login) ||
				(async () => {
					throw Error(issue || "请在终端运行 agy login");
				}),
			refreshToken: async (credentials) => credentials,
			getApiKey: () => "agy-local",
		},
		models,
		refreshModels: catalog,
		streamSimple: agyStream(bin ?? "", childEnv, { acp: supportsAcp }),
	} satisfies ProviderConfig;
}

export default async function register(pi: ExtensionAPI) {
	let profile: Profile | undefined;
	pi.events.emit("pi-lab-tools:agy-profile:v1", {
		reply: (value: Profile) => {
			profile = value;
		},
	});
	const login: OAuth["login"] = (callbacks) => {
		let response: ReturnType<OAuth["login"]> | undefined;
		pi.events.emit("pi-lab-tools:agy-login:v1", {
			callbacks,
			reply: (value: ReturnType<OAuth["login"]>) => {
				response = value;
			},
		});
		return response ?? Promise.reject(Error("请在终端运行 agy login"));
	};
	pi.registerProvider("antigravity", await agyConfig(process.env, profile, profile ? login : undefined));
}
