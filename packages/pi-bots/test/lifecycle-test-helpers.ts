import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { saveChildReceipt } from "../src/runtime/completion-gate.js";

export async function reportSuccess(pi: ExtensionAPI, sessionId: string, summary: string): Promise<void> {
	await saveChildReceipt(pi, sessionId, { outcome: "succeeded", verdict: "pass", summary });
}
