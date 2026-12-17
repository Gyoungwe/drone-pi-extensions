import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
	DefaultPackageManager,
	DefaultResourceLoader,
	type ExtensionAPI,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { RunContext } from "../types.js";
import {
	buildChildSettingsInit,
	filterChildExtensions,
	needsWritableChildExtensions,
} from "./child-extensions.js";

function installedRoots(pi: ExtensionAPI, run: RunContext, agentDir: string): string[] {
	const settings = pi.getSettings();
	const manager = new DefaultPackageManager({
		cwd: run.cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(settings),
	});
	return (settings.packages ?? []).flatMap((spec) => {
		const source = typeof spec === "string" ? spec : spec.source;
		const root = manager.getInstalledPath(source, "user") ?? manager.getInstalledPath(source, "project");
		return root ? [root] : [];
	});
}

/** Hosts such as Drone load built-in packages by path, outside `settings.packages`. */
function loadedRoots(pi: ExtensionAPI): string[] {
	return pi.getAllTools().flatMap((tool) => {
		const path = tool.sourceInfo?.path;
		if (!path || !isAbsolute(path)) return [];
		for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
			if (existsSync(join(dir, "package.json"))) return [dir];
		}
		return [];
	});
}

export function ephemeralEntries(pi: ExtensionAPI, run: RunContext, agentDir: string): string[] {
	const wanted = new Set(["@gyoungwe/pi-bots"]);
	if (run.bot.capabilities?.egress) wanted.add("@gyoungwe/pi-research");
	const entries: string[] = [];
	for (const root of new Set([...installedRoots(pi, run, agentDir), ...loadedRoots(pi)])) {
		if (!existsSync(join(root, "package.json"))) continue;
		const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (!wanted.delete(manifest.name)) continue;
		for (const entry of manifest.pi?.extensions ?? []) {
			if (/^(?:\.\/)?dist\/index\.readonly\.[cm]?[jt]s$/u.test(entry)) entries.push(resolve(root, entry));
		}
	}
	return entries;
}

export async function childLoader(pi: ExtensionAPI, run: RunContext, agentDir: string) {
	const { bot, cwd } = run;
	const ephemeral = bot.sourceKind === "ephemeral";
	const writable = !ephemeral && needsWritableChildExtensions(bot);
	const init = buildChildSettingsInit(ephemeral ? { ...bot, extensions: [] } : bot, pi.getSettings());
	const childSettings = SettingsManager.inMemory(init);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager: childSettings,
		eventBus: pi.events,
		noExtensions: !init.packages?.length,
		additionalExtensionPaths: ephemeral ? bot.extensions : [],
		noSkills: bot.skills.length === 0,
		noPromptTemplates: true,
		extensionsOverride: (base) => {
			const extensions = filterChildExtensions(base.extensions, writable);
			if (ephemeral) {
				for (const extension of extensions) {
					for (const { definition } of extension.tools.values()) {
						if (bot.tools.includes(definition.name)) definition.exposure = "direct";
					}
				}
			}
			return { ...base, extensions };
		},
	});
	await loader.reload();
	return { loader, childSettings };
}
