import { mkdtempSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDecisionPoint } from "../src/decisions/decision-point.js";

/** A request the fake System One service received. */
export interface FakeRequest {
	readonly method: string;
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	readonly raw: string;
	readonly body: {
		model: string;
		state: Record<string, unknown>;
		questions: Record<string, { type: string }>;
	};
}

export type FakeReply =
	| { readonly status?: number; readonly json: unknown }
	| { readonly status?: number; readonly text: string; readonly location?: string }
	| "hang";

/** Answers every sub-question confidently; `yes` lists the bool questions answered true. */
export function confidentAnswers(
	questions: FakeRequest["body"]["questions"],
	yes: readonly string[] = [],
	probability = 0.97,
): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(questions).map(([id, q]) => {
			if (q.type === "noul")
				return [id, { type: "noul", noul: yes.includes(id) ? probability : 1 - probability }];
			if (q.type === "choice") {
				const choice = Object.keys((q as unknown as { criteria: Record<string, string> }).criteria)[0];
				return [
					id,
					{ type: "choice", choice, probabilities: { [choice]: probability }, confidence: probability },
				];
			}
			return [id, { type: "score", score: 0.9, confidence: probability }];
		}),
	);
}

/** Local HTTP stand-in for a System One decision service; never leaves 127.0.0.1. */
export async function startFakeDecisionService(reply: (request: FakeRequest) => FakeReply) {
	const requests: FakeRequest[] = [];
	const server: Server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const body = raw ? JSON.parse(raw) : ({ model: "", state: {}, questions: {} } as FakeRequest["body"]);
			const request = { method: req.method ?? "GET", path: req.url ?? "", headers: req.headers, raw, body };
			requests.push(request);
			const answer = reply(request);
			if (answer === "hang") return;
			const location = "location" in answer && answer.location ? { location: answer.location } : {};
			res.writeHead(answer.status ?? 200, { "content-type": "application/json", ...location });
			res.end("json" in answer ? JSON.stringify(answer.json) : answer.text);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1/`,
		requests,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

/** fetch that refuses anything but the loopback interface, so no test can reach a real service. */
export const loopbackOnlyFetch: typeof fetch = (input, init) => {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.hostname !== "127.0.0.1") throw new Error(`test fetch refused non-loopback URL ${url.host}`);
	return fetch(input, init);
};

export const TEST_KEY = "sk-test-decision-key-DO-NOT-LEAK";

/** A decision point over a fresh agent directory, enabled against `baseUrl` with a test key. */
export async function enabledDecisionPoint(
	baseUrl: string,
	options: { timeoutMs?: number; key?: boolean } = {},
) {
	const agentDir = mkdtempSync(join(tmpdir(), "drone-decisions-"));
	const point = createDecisionPoint({
		agentDir: () => agentDir,
		baseUrl,
		...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
		fetch: loopbackOnlyFetch,
	});
	await point.saveSettings({ enabled: true });
	if (options.key !== false) await point.setApiKey(TEST_KEY);
	return { agentDir, point };
}
