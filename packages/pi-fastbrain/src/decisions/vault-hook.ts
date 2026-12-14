import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isObj } from "./parser.js";
import { collectProjectVaultCandidates } from "./vault.js";
import type { RecallCandidatesRequest } from "./vault-candidates.js";

function isRequest(v: unknown): v is RecallCandidatesRequest {
	return (
		isObj(v) &&
		v.v === 1 &&
		typeof v.query === "string" &&
		typeof v.add === "function" &&
		typeof v.waitUntil === "function"
	);
}
export function listenVault(pi: ExtensionAPI, ctx: ExtensionContext) {
	const lookup = {
		async query(query: string, input: unknown, cwd: string) {
			let response: Promise<unknown> | undefined;
			pi.events.emit("pi-knowledge:read", {
				v: 1,
				query,
				input,
				cwd,
				reply: (work: Promise<unknown>) => {
					if (response !== undefined) {
						// Ignore redundant replies from overlapping sessions without leaking unhandled rejections.
						void Promise.resolve(work).catch(() => undefined);
						return;
					}
					response = work;
				},
			});
			const value = await response;
			return isObj(value) && value.v === 1 ? value.result : undefined;
		},
	};
	return pi.events.on("pi-knowledge:recall-candidates/v1", (raw) => {
		if (!isRequest(raw) || !ctx.isProjectTrusted()) return;
		const deadline = AbortSignal.timeout(1500);
		const work = collectProjectVaultCandidates(
			lookup,
			ctx.cwd,
			raw,
			{ projectTrusted: true },
			() => deadline.aborted,
		).catch(() => undefined);
		raw.waitUntil?.(
			Promise.race([
				work,
				new Promise<void>((resolve) => deadline.addEventListener("abort", () => resolve(), { once: true })),
			]),
		);
	});
}
