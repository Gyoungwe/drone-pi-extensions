import { readCoreSettings } from "../settings.js";

/** Where the merged Pi settings come from; the entry points it at `pi.getSettings` once per load. */
const settingsSource: { read: () => unknown } = { read: () => undefined };

/** Text is deep inside the task runtime, which has no Pi handle; the entry wires the settings here. */
function useLanguageSettings(read: () => unknown) {
	settingsSource.read = read;
}

function hostLanguage(): "zh" | "en" {
	return readCoreSettings(settingsSource.read()).replyLanguage === "zh" ? "zh" : "en";
}

function bilingual(zh: string, en: string) {
	return hostLanguage() === "zh"
		? `${zh}
${en}`
		: en;
}

export { bilingual, hostLanguage, useLanguageSettings };
