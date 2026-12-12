import { execFile } from "node:child_process";
import { access, constants } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { ExtensionAPI, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { agyStream } from "./agy-stream.js";

async function executable(env: NodeJS.ProcessEnv) {
	const file = process.platform === "win32" ? "agy.exe" : "agy";
	const candidates = env.AGY_BIN
		? [env.AGY_BIN]
		: [
				...(env.PATH ?? "").split(delimiter).map((dir) => join(dir, file)),
				join(homedir(), ".local", "bin", file),
			];
	for (const path of candidates) {
		if (!isAbsolute(path)) continue;
		if (
			await access(path, constants.X_OK).then(
				() => true,
				() => false,
			)
		)
			return path;
	}
	return undefined;
}

async function query(path: string, arg: string, env: NodeJS.ProcessEnv) {
	try {
		return (
			await promisify(execFile)(path, [arg], { env, timeout: arg === "models" ? 12000 : 3000 })
		).stdout.trim();
	} catch {
		return "";
	}
}

function model(id: string, name: string) {
	return {
		id,
		name,
		input: ["text" as const],
		reasoning: true,
		contextWindow: 128000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
	};
}

type OAuth = NonNullable<ProviderConfig["oauth"]>;
interface Profile {
	home: string;
	geminiDir: string;
	appDataDir: string;
}

export async function agyConfig(env: NodeJS.ProcessEnv, profile?: Profile, login?: OAuth["login"]) {
	const bin = await executable(env);
	const version = bin ? await query(bin, "--version", env) : "";
	const match = /(\d+)\.(\d+)\.(\d+)/u.exec(version);
	const supported =
		match &&
		(Number(match[1]) > 1 ||
			(Number(match[1]) === 1 &&
				(Number(match[2]) > 3 || (Number(match[2]) === 3 && Number(match[3]) >= 5))));
	const issue = !bin ? "未安装 agy" : !supported ? "请升级 agy 至 1.3.5 或更高版本" : "";
	const childEnv = {
		...env,
		AGY_CLI_DISABLE_AUTO_UPDATE: "1",
		...(profile
			? {
					HOME: profile.home,
					USERPROFILE: profile.home,
					GEMINI_HOME: profile.geminiDir,
					ANTIGRAVITY_APP_DATA_DIR: profile.appDataDir,
					AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
				}
			: {}),
	};
	async function catalog() {
		if (!bin || issue) return [];
		const rows = (await query(bin, "models", childEnv)).split("\n").flatMap((row) => {
			const [id, name] = row.split("\t");
			return id && /^[\w./:-]+$/u.test(id) && name ? [model(id, name.trim())] : [];
		});
		return rows.length ? rows : [model("default", "Antigravity · agy 默认模型")];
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
		streamSimple: agyStream(bin ?? "", childEnv),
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
