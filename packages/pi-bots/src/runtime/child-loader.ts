import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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

export function ephemeralEntries(pi: ExtensionAPI, run: RunContext, agentDir: string): string[] {
	const settings = pi.getSettings();
	const manager = new DefaultPackageManager({
		cwd: run.cwd,
		agentDir,
		settingsManager: SettingsManager.inMemory(settings),
	});
	const wanted = new Set(["@gyoungwe/pi-bots"]);
	if (run.bot.capabilities?.egress) wanted.add("@gyoungwe/pi-research");
	const entries: string[] = [];
	for (const spec of settings.packages ?? []) {
		const source = typeof spec === "string" ? spec : spec.source;
		const root = manager.getInstalledPath(source, "user") ?? manager.getInstalledPath(source, "project");
		if (!root || !existsSync(join(root, "package.json"))) continue;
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
