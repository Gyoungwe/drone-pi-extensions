import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const procResources = () => (process as NodeJS.Process & { readonly resourcesPath?: string }).resourcesPath;
export function resolveLayaWorkerScriptPath(opts?: {
	readonly workerScriptPath?: string;
	readonly slotDir?: string;
	readonly resourcesPath?: string;
}): string {
	if (opts?.workerScriptPath) return resolve(opts.workerScriptPath);
	const slotDir = opts?.slotDir;
	const slotScript = slotDir ? resolve(slotDir, "laya-worker", "laya-local-worker.mjs") : "";
	if (slotScript && existsSync(slotScript)) return slotScript;
	const res = opts?.resourcesPath;
	const packaged = res ? resolve(res, "laya-worker", "laya-local-worker.mjs") : "";
	if (packaged && existsSync(packaged)) return packaged;
	const dir = dirname(fileURLToPath(import.meta.url));
	return resolve(
		dir,
		basename(dir) === "dist" ? ".." : "../..",
		"resources/laya-worker/laya-local-worker.mjs",
	);
}

export function resolveLayaWorkerRuntime(opts?: {
	readonly nodeBinary?: string;
	readonly resourcesPath?: string;
	readonly isPackaged?: boolean;
}): { readonly execPath: string; readonly envOverrides: Record<string, string> } {
	if (opts?.nodeBinary) return { execPath: resolve(opts.nodeBinary), envOverrides: {} };
	const res = opts?.resourcesPath ?? procResources();
	const bundled = res && join(res, "plugin-runtime", process.platform === "win32" ? "node.exe" : "node");
	if (bundled && existsSync(bundled)) return { execPath: bundled, envOverrides: {} };
	if (opts?.isPackaged ?? Boolean(res && existsSync(join(res, "app.asar")))) {
		throw new Error("Bundled plugin-runtime Node binary not found in packaged app");
	}
	const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
	return { execPath: process.execPath, envOverrides: isElectron ? { ELECTRON_RUN_AS_NODE: "1" } : {} };
}
