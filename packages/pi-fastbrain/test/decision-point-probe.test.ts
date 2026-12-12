import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DECISION_POINTS } from "../src/contracts.js";
import { listAvailableJevModels, pickLatestJevModel } from "../src/decisions/client.js";
import { createDecisionPoint } from "../src/decisions/decision-point.js";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	startFakeDecisionService,
	TEST_KEY,
} from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function service(reply: (request: FakeRequest) => FakeReply) {
	const fake = await startFakeDecisionService(reply);
	closers.push(fake.close);
	return fake;
}

async function createDelayedPoint(prefix: string) {
	let markStarted: (() => void) | undefined;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	let finish: ((reply: Response) => void) | undefined;
	const delayedFetch: typeof fetch = async () => {
		markStarted?.();
		return new Promise<Response>((resolve) => {
			finish = resolve;
		});
	};
	const agentDir = mkdtempSync(join(tmpdir(), prefix));
	const point = createDecisionPoint({
		agentDir: () => agentDir,
		baseUrl: "http://127.0.0.1:9999/v1/",
		fetch: delayedFetch,
	});
	await point.saveSettings({ enabled: true });
	await point.setApiKey(TEST_KEY);
	const respond = (body: unknown) =>
		finish?.(
			new Response(JSON.stringify(body), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
	return { point, started, respond };
}

describe("listAvailableJevModels & pickLatestJevModel", () => {
	it("extracts unique concrete jev-* models from data/models/array shapes sorted newest first", () => {
		expect(
			listAvailableJevModels({
				data: [
					{ id: "jev-latest" },
					{ id: "jev-preview" },
					{ id: "jev-1.14.0" },
					{ id: "jev-1.14.0-beta" },
					{ id: "JEV-1.14.0" },
					{ id: "gpt-5" },
					{ id: "jev-" },
				],
			}),
		).toEqual(["jev-1.14.0", "jev-1.14.0-beta", "jev-preview"]);
		expect(listAvailableJevModels({ models: [{ name: "jev-preview" }, { name: "jev-2.0.0" }] })).toEqual([
			"jev-2.0.0",
			"jev-preview",
		]);
		expect(listAvailableJevModels(["jev-1.12.0", "jev-latest", "jev-1.15.0"])).toEqual([
			"jev-1.15.0",
			"jev-1.12.0",
		]);
		expect(listAvailableJevModels({ data: [{ id: "jev-latest" }] })).toEqual([]);
	});

	it("prefers numeric semver over preview/prerelease/alias and handles case variants", () => {
		expect(
			pickLatestJevModel({
				data: [{ id: "jev-2.0.0" }, { id: "jev-preview" }, { id: "JEV-latest" }, { id: "jev-" }],
			}),
		).toBe("jev-2.0.0");
		expect(
			pickLatestJevModel({
				data: [{ id: "jev-1.14.0-beta" }, { id: "jev-1.14.0" }, { id: "jev-1.13.9" }],
			}),
		).toBe("jev-1.14.0");
		expect(pickLatestJevModel({ models: [{ model: "JEV-1.15.0" }, { model: "jev-1.14.9" }] })).toBe(
			"JEV-1.15.0",
		);
		expect(pickLatestJevModel({ data: [{ id: "gpt-5" }, { id: "jev-" }] })).toBeUndefined();
	});
});

describe("probeDecisionModel security & error mapping", () => {
	it.each([401, 403])("does not fall back to /systemone on HTTP %s from /models", async (status) => {
		const fake = await service((req) =>
			req.method === "GET"
				? { status, text: "unauthorized" }
				: { json: { model: "jev-1.14.0", answers: confidentAnswers(req.body.questions) } },
		);
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: false, enabled: true, reason: "http-error" });
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
	});

	it("does not follow 3xx redirects on GET /models", async () => {
		const elsewhere = await service(() => ({ json: { data: [{ id: "jev-1.14.0" }] } }));
		const port = new URL(elsewhere.baseUrl).port;
		const fake = await service(() => ({
			status: 302,
			text: "",
			location: `http://127.0.0.1:${port}/v1/models`,
		}));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: false, reason: "network" });
		expect(elsewhere.requests).toHaveLength(0);
	});

	it("marks non-object HTTP 200 JSON from /models as malformed", async () => {
		const fake = await service(() => ({ json: "ok" }));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		expect(await point.testConnection()).toMatchObject({ ok: false, reason: "malformed" });
	});
});

describe("testConnection concurrency", () => {
	it("does not resurrect resolvedModel and preserves points when clearApiKey runs while testConnection is in flight", async () => {
		const { point, started, respond } = await createDelayedPoint("drone-decisions-race-");
		const customPoints = {
			...DEFAULT_DECISION_POINTS,
			catalogClassify: false,
			turnRouting: true,
			routineScreening: false,
		};
		await point.saveSettings({ enabled: true, points: customPoints });
		const probePromise = point.testConnection();
		await started;
		await point.clearApiKey();
		respond({ data: [{ id: "jev-1.14.0" }] });
		const res = await probePromise;
		expect(res.model).toBeUndefined();
		expect(await point.getSettings()).toEqual({
			enabled: true,
			engine: "typesafe-cloud",
			localModelDir: null,
			points: customPoints,
			apiKeySet: false,
			corpusCaptureEnabled: false,
		});
	});

	it("preserves concurrent saveSettings toggle and points while testConnection is in flight", async () => {
		const { point, started, respond } = await createDelayedPoint("drone-decisions-toggle-");
		const probePromise = point.testConnection();
		await started;
		await point.saveSettings({ enabled: false });
		respond({ data: [{ id: "jev-1.14.3" }] });
		const res = await probePromise;
		expect(res).toMatchObject({
			ok: true,
			enabled: false,
			model: "jev-1.14.3",
			availableModels: ["jev-1.14.3"],
		});
		expect(await point.getSettings()).toEqual({
			enabled: false,
			engine: "typesafe-cloud",
			localModelDir: null,
			points: DEFAULT_DECISION_POINTS,
			apiKeySet: true,
			corpusCaptureEnabled: false,
			resolvedModel: "jev-1.14.3",
			availableModels: ["jev-1.14.3"],
		});
	});
});

describe("selectedModel switching & availableModels caching", () => {
	it("caches availableModels on probe, uses selectedModel for classify & fallback test, and clears cache on clearApiKey", async () => {
		let modelsSupported = true;
		const fake = await service((req) => {
			if (req.method === "GET" && req.path === "/v1/models") {
				return modelsSupported
					? { json: { models: [{ name: "jev-latest" }, { name: "jev-preview" }, { name: "jev-1.14.0" }] } }
					: { status: 404, text: "not found" };
			}
			return {
				json: {
					model: String(req.body.model),
					answers: confidentAnswers(req.body.questions),
				},
			};
		});
		const { point } = await enabledDecisionPoint(fake.baseUrl);

		const probe = await point.testConnection();
		expect(probe).toMatchObject({
			ok: true,
			model: "jev-1.14.0",
			availableModels: ["jev-1.14.0", "jev-preview"],
		});
		expect(await point.getSettings()).toMatchObject({
			resolvedModel: "jev-1.14.0",
			availableModels: ["jev-1.14.0", "jev-preview"],
		});

		const switched = await point.saveSettings({ enabled: true, selectedModel: "jev-preview" });
		expect(switched.selectedModel).toBe("jev-preview");

		// Classification request uses the explicitly selected model.
		await point.decide({ question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } });
		const classifyReq = fake.requests.find((r) => r.method === "POST" && r.path === "/v1/systemone");
		expect(classifyReq?.body.model).toBe("jev-preview");

		// Connection test reports the selected model even via /models probe and uses it on /systemone fallback.
		expect(await point.testConnection()).toMatchObject({
			ok: true,
			model: "jev-preview",
			availableModels: ["jev-1.14.0", "jev-preview"],
		});
		modelsSupported = false;
		expect(await point.testConnection()).toMatchObject({ ok: true, model: "jev-preview" });
		const postReqs = fake.requests.filter((r) => r.method === "POST");
		expect(postReqs[postReqs.length - 1]?.body.model).toBe("jev-preview");

		// Switching back to jev-latest restores automatic rolling alias.
		const reset = await point.saveSettings({ enabled: true, selectedModel: "jev-latest" });
		expect(reset.selectedModel).toBeUndefined();
		await point.decide({ question: "tool-risk.v1", input: { toolName: "bash", command: "ls" } });
		const latestPost = fake.requests.filter((r) => r.method === "POST").at(-1);
		expect(latestPost?.body.model).toBe("jev-latest");

		// Invalid model id is rejected.
		await expect(point.saveSettings({ enabled: true, selectedModel: "gpt-4" })).rejects.toThrow();

		// Clearing API key clears resolvedModel and availableModels.
		const cleared = await point.clearApiKey();
		expect(cleared.resolvedModel).toBeUndefined();
		expect(cleared.availableModels).toBeUndefined();
	});
});
