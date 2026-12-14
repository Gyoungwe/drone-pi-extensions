import { join } from "node:path";
import { readJsonIfExists } from "@gyoungwe/node-runtime/json-guard";
import { createLogger } from "../log.js";
import { droneDir } from "../storage/drone-dir.js";

export const JEV_OFFICIAL_BASE_URL = "https://api.typesafe.ai/v1/";
export const DECISION_KEY_SLOT = "drone-decision-model";
export const settingsPath = (dir: string) => join(droneDir(dir), "decision-model.json");
export const authPath = (dir: string) => join(droneDir(dir), "credentials.json");

export function decisionMode(
	mode: unknown,
	legacy?: { readonly enabled?: unknown; readonly engine?: unknown },
): "local" | "jev" | null {
	if (mode === "local" || mode === "jev") return mode;
	if (mode === null) return null;
	if (mode === undefined && legacy?.enabled === true) {
		return legacy.engine === "laya-local" ? "local" : "jev";
	}
	return null;
}

export function boundKey(auth: Record<string, unknown>, baseUrl: string) {
	const entry = auth[DECISION_KEY_SLOT] as { key?: unknown; origin?: unknown } | undefined;
	const bound = entry?.origin === new URL(baseUrl).origin;
	return bound && typeof entry?.key === "string" && entry.key ? entry.key : undefined;
}

async function readStatusFile(path: string) {
	try {
		return (await readJsonIfExists<Record<string, unknown>>(path)) ?? {};
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		createLogger("json-store").warn("json 文件损坏，read 回退默认值");
		return {};
	}
}

export async function readStatus(dir: string) {
	const settings = await readStatusFile(settingsPath(dir));
	const auth = await readStatusFile(authPath(dir));
	return {
		mode: decisionMode(settings.mode, settings),
		keySet: Boolean(boundKey(auth, JEV_OFFICIAL_BASE_URL)),
	};
}
