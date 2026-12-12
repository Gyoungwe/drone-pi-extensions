import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_DECISION_POINTS } from "../src/contracts.js";
import { createDecisionPoint } from "../src/decisions/decision-point.js";
import { decisionEgress } from "../src/decisions/egress.js";
import { DECISION_QUESTIONS, type DecisionQuestionId } from "../src/decisions/questions.js";
import { JEV_DECISION_TIMEOUT_MS, JEV_MODEL_ALIAS, JEV_PROBE_TIMEOUT_MS } from "../src/decisions/store.js";
import {
	confidentAnswers,
	enabledDecisionPoint,
	type FakeReply,
	type FakeRequest,
	loopbackOnlyFetch,
	startFakeDecisionService,
	TEST_KEY,
} from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
});

async function service(reply: (request: FakeRequest) => FakeReply = (r) => ok(r)) {
	const fake = await startFakeDecisionService(reply);
	closers.push(fake.close);
	return fake;
}

const ok = (
	request: FakeRequest,
	yes: readonly string[] = [],
	probability?: number,
	model = "jev-1.14.0",
): FakeReply => ({
	json: {
		model,
		answers: confidentAnswers(request.body.questions, yes, probability),
		usage: { input_tokens: 40, output_tokens: 4 },
	},
});

function readTrail(agentDir: string): unknown[] {
	return JSON.parse(readFileSync(join(agentDir, "pi-fastbrain", "decision-trail.json"), "utf8"));
}

describe("decision point transport (step 0 evidence)", () => {
	it("posts System One JSON to <baseUrl>/systemone with only bearer auth and content type", async () => {
		const fake = await service();
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const decision = await point.decide({
			question: "tool-risk.v1",
			input: { toolName: "bash", command: "ls" },
		});
		expect(decision).toMatchObject({ source: "model", verdicts: { deletesFiles: { value: false } } });
		expect(fake.requests).toHaveLength(1);
		const [request] = fake.requests;
		expect(request.path).toBe("/v1/systemone");
		expect(request.headers.authorization).toBe(`Bearer ${TEST_KEY}`);
		expect(request.headers["content-type"]).toBe("application/json");
		expect(Object.keys(request.body).sort()).toEqual(["model", "questions", "state"]);
		expect(request.body.model).toBe(JEV_MODEL_ALIAS);
		expect(request.body.state).toEqual({ toolName: "bash", command: "ls" });
		expect(request.body.questions.deletesFiles.type).toBe("noul");
		expect((await point.getSettings()).resolvedModel).toBe("jev-1.14.0");
	});

	it("probes zero-cost GET /models first and caches latest concrete jev version", async () => {
		const fake = await service((req) => {
			if (req.method === "GET" && req.path === "/v1/models") {
				return {
					json: {
						data: [{ id: "jev-latest" }, { id: "jev-1.12.0" }, { id: "jev-1.14.2" }, { id: "other-1" }],
					},
				};
			}
			return ok(req);
		});
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: true, enabled: true, model: "jev-1.14.2" });
		expect(fake.requests).toHaveLength(1);
		expect(fake.requests[0]).toMatchObject({ method: "GET", path: "/v1/models" });
		expect((await point.getSettings()).resolvedModel).toBe("jev-1.14.2");
	});

	it("falls back to /systemone probe when /models returns 404 and captures concrete model", async () => {
		const fake = await service((req) => {
			if (req.method === "GET" && req.path === "/v1/models") return { status: 404, text: "not found" };
			return ok(req, [], undefined, "jev-1.15.0");
		});
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		await point.saveSettings({ enabled: false });
		const res = await point.testConnection();
		expect(res).toMatchObject({ ok: true, enabled: false, model: "jev-1.15.0" });
		expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual([
			"GET /v1/models",
			"POST /v1/systemone",
		]);
		expect((await point.getSettings()).resolvedModel).toBe("jev-1.15.0");
	});

	it("parses TypeSafe ModelMetadataList { models: [{ name }] } from GET /models", async () => {
		const fake = await service((req) =>
			req.method === "GET" && req.path === "/v1/models"
				? { json: { models: [{ name: "jev-latest" }, { name: "jev-preview" }] } }
				: ok(req),
		);
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		expect(await point.testConnection()).toMatchObject({ ok: true, enabled: true, model: "jev-preview" });
		expect((await point.getSettings()).resolvedModel).toBe("jev-preview");
	});
});

const SECRET_FILE = "FILE-CONTENT-7f3a: patient_id,genotype";
const SAMPLE_DATA = "SAMPLE-DATA-91bc ACGTACGT";
const MEMORY_BODY = "MEMORY-BODY-55de the user's private note";
const LONG = `LONG-${"x".repeat(5000)}-TAIL`;

function hostileInput(declared: readonly string[]): Record<string, unknown> {
	const input: Record<string, unknown> = {
		fileContent: SECRET_FILE,
		sampleData: SAMPLE_DATA,
		memoryBody: MEMORY_BODY,
		body: MEMORY_BODY,
		content: { text: SECRET_FILE },
		extra: "UNDECLARED-FIELD",
	};
	for (const field of declared) input[field] = LONG;
	return input;
}

describe("egress whitelist", () => {
	const ids = Object.keys(DECISION_QUESTIONS) as DecisionQuestionId[];

	it.each(ids)("%s sends only declared fields, cut to their limits, and counts the rest", async (id) => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		const declared = Object.keys(DECISION_QUESTIONS[id].egress);
		const input = hostileInput(declared);
		const preview = decisionEgress(id, input);
		await point.decide({ question: id, input });

		const [request] = fake.requests;
		for (const secret of [SECRET_FILE, SAMPLE_DATA, MEMORY_BODY, "UNDECLARED-FIELD", "-TAIL"])
			expect(request.raw).not.toContain(secret);
		expect(Object.keys(request.body.state).sort()).toEqual([...declared].sort());
		for (const field of declared)
			expect(request.body.state[field]).toHaveLength(DECISION_QUESTIONS[id].egress[field]);
		expect(request.body.state).toEqual(preview.context.state);
		expect(preview.dropped).toEqual(["fileContent", "sampleData", "memoryBody", "body", "content", "extra"]);

		const trail = readTrail(agentDir);
		expect(trail).toEqual([
			expect.objectContaining({ question: id, dropped: 6, truncated: declared.length }),
		]);
		const stored = JSON.stringify(trail);
		for (const text of [SECRET_FILE, SAMPLE_DATA, MEMORY_BODY, "xxxxxxxxxx", "UNDECLARED-FIELD"])
			expect(stored).not.toContain(text);
		expect(trail[0]).toMatchObject({ sent: { sha256: expect.stringMatching(/^[0-9a-f]{64}$/) } });
	});

	it("drops a declared field that is not text", () => {
		const egress = decisionEgress("tool-risk.v1", { toolName: "bash", command: { argv: ["rm"] } });
		expect(egress.context.state).toEqual({ toolName: "bash" });
		expect(egress.dropped).toEqual(["command"]);
	});
});

const ASK = { toolName: "bash", command: "make clean" };

describe("failures fall back to the deterministic answer", () => {
	async function expectFallback(
		point: Awaited<ReturnType<typeof enabledDecisionPoint>>["point"],
		reason: string,
	) {
		const decision = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(decision).toMatchObject({ source: "fallback", reason });
		expect(Object.values(decision.verdicts).every((answer) => answer.value === true)).toBe(true);
	}

	it("no key: falls back and is recorded", async () => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { key: false });
		await expectFallback(point, "no-key");
		expect(fake.requests).toHaveLength(0);
		expect(readTrail(agentDir)[0]).toMatchObject({ source: "fallback", reason: "no-key" });
	});

	it("feature off: falls back without any request", async () => {
		const fake = await service();
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		await point.saveSettings({ enabled: false });
		await expectFallback(point, "disabled");
		expect(fake.requests).toHaveLength(0);
	});

	const failures: [string, string, (r: FakeRequest) => FakeReply][] = [
		["server error", "http-error", () => ({ status: 500, text: "boom" })],
		["malformed answers", "malformed", () => ({ json: { answers: { deletesFiles: { type: "choice" } } } })],
		["low confidence", "low-confidence", (r) => ok(r, [], 0.6)],
		["probability outside 0..1", "malformed", (r) => ok(r, [], -3)],
		["HTML instead of JSON", "malformed", () => ({ text: "<html>ok</html>" })],
	];
	it.each(failures)("%s: falls back with reason %s", async (_name, reason, reply) => {
		const fake = await service(reply);
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		await expectFallback(point, reason);
		expect(readTrail(agentDir)[0]).toMatchObject({ source: "fallback", reason });
	});

	it("refused connection: falls back with reason network", async () => {
		const fake = await service();
		await fake.close();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		await expectFallback(point, "network");
		expect(readTrail(agentDir)[0]).toMatchObject({ reason: "network" });
	});

	it("hanging service: gives up after the timeout", async () => {
		const fake = await service(() => "hang");
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { timeoutMs: 200 });
		const started = Date.now();
		await expectFallback(point, "timeout");
		expect(Date.now() - started).toBeLessThan(2 * 200 + 1000);
		expect(readTrail(agentDir)[0]).toMatchObject({ reason: "timeout" });
	});

	it("default timeout is 4500 ms for decisions and 6000 ms for probes", async () => {
		expect(JEV_DECISION_TIMEOUT_MS).toBe(4500);
		expect(JEV_PROBE_TIMEOUT_MS).toBe(6000);
		const fake = await service(() => "hang");
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const started = Date.now();
		await expect(point.decide({ question: "tool-risk.v1", input: ASK })).resolves.toMatchObject({
			reason: "timeout",
		});
		const elapsed = Date.now() - started;
		expect(elapsed).toBeGreaterThanOrEqual(4400);
		expect(elapsed).toBeLessThan(6500);
	}, 10_000);
});

const baseView = (apiKeySet: boolean) => ({
	enabled: true,
	engine: "typesafe-cloud",
	localModelDir: null,
	points: DEFAULT_DECISION_POINTS,
	apiKeySet,
	corpusCaptureEnabled: false,
});

describe("settings and key", () => {
	it("reports only whether a key is set, and the key appears in no result, trail or log", async () => {
		const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "info"), vi.spyOn(console, "warn")];
		const fake = await service(() => ({ status: 500, text: "boom" }));
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl, { key: false });
		expect((await point.getSettings()).apiKeySet).toBe(false);
		const results: unknown[] = [await point.setApiKey(` ${TEST_KEY} `), await point.getSettings()];
		results.push(await point.testConnection(), await point.decide({ question: "tool-risk.v1", input: ASK }));
		expect(results[1]).toEqual(baseView(true));
		expect(results[2]).toMatchObject({ ok: false, enabled: true, reason: "http-error" });
		expect(JSON.stringify(results)).not.toContain(TEST_KEY);
		expect(JSON.stringify(readTrail(agentDir))).not.toContain(TEST_KEY);
		for (const spy of logs) expect(JSON.stringify(spy.mock.calls)).not.toContain(TEST_KEY);
		expect(JSON.parse(readFileSync(join(agentDir, "pi-fastbrain", "credentials.json"), "utf8"))).toEqual({
			"drone-decision-model": { type: "api_key", key: TEST_KEY, origin: new URL(fake.baseUrl).origin },
		});
		expect(await point.clearApiKey()).toEqual(baseView(false));
		for (const spy of logs) spy.mockRestore();
	});

	it("clears cached resolvedModel when clearing key and ignores legacy endpoint fields on disk", async () => {
		const fake = await service((req) =>
			req.method === "GET" ? { json: { data: [{ id: "jev-1.14.0" }] } } : ok(req),
		);
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		writeFileSync(
			join(agentDir, "pi-fastbrain", "decision-model.json"),
			JSON.stringify({ mode: "jev", baseUrl: "https://evil.example/v1/", model: "old", timeoutMs: 999 }),
		);
		expect(await point.getSettings()).toEqual(baseView(true));
		await point.testConnection();
		expect((await point.getSettings()).resolvedModel).toBe("jev-1.14.0");
		expect(await point.clearApiKey()).toEqual(baseView(false));
		expect(JSON.parse(readFileSync(join(agentDir, "pi-fastbrain", "decision-model.json"), "utf8"))).toEqual({
			mode: "jev",
			engine: "typesafe-cloud",
			localModelDir: null,
			points: DEFAULT_DECISION_POINTS,
			corpusCaptureEnabled: false,
		});
	});
});

describe("connection probe & trail limit", () => {
	it("tests the connection even while the feature is off", async () => {
		const fake = await service((req) =>
			req.method === "GET" ? { json: { data: [{ id: "jev-1.14.0" }] } } : ok(req),
		);
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		await point.saveSettings({ enabled: false });
		expect(await point.testConnection()).toMatchObject({ ok: true, enabled: false, model: "jev-1.14.0" });
		expect(fake.requests).toHaveLength(1);
	});

	it("keeps the trail within its limit", async () => {
		const fake = await service();
		const { agentDir, point } = await enabledDecisionPoint(fake.baseUrl);
		const { DECISION_TRAIL_LIMIT } = await import("../src/decisions/store.js");
		const path = join(agentDir, "pi-fastbrain", "decision-trail.json");
		const old = Array.from({ length: DECISION_TRAIL_LIMIT }, (_, i) => ({ t: String(i) }));
		await import("node:fs/promises").then((fs) => fs.writeFile(path, JSON.stringify(old)));
		await point.decide({ question: "tool-risk.v1", input: ASK });
		const trail = readTrail(agentDir) as { t: string }[];
		expect(trail).toHaveLength(DECISION_TRAIL_LIMIT);
		expect(trail[0].t).toBe("1");
	});
});

describe("review hardening", () => {
	const clockedPoint = async (baseUrl: string, clock: { now: number }) => {
		const agentDir = mkdtempSync(join(tmpdir(), "drone-decisions-"));
		const point = createDecisionPoint({
			agentDir: () => agentDir,
			baseUrl,
			timeoutMs: 200,
			fetch: loopbackOnlyFetch,
			now: () => clock.now,
		});
		await point.saveSettings({ enabled: true });
		await point.setApiKey(TEST_KEY);
		return point;
	};

	it("pauses a service that keeps failing, then tries it again", async () => {
		const fake = await service(() => "hang");
		const clock = { now: 1_000 };
		const point = await clockedPoint(fake.baseUrl, clock);
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		const started = Date.now();
		const paused = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(paused).toMatchObject({ source: "fallback", reason: "timeout" });
		expect(Date.now() - started).toBeLessThan(150);
		expect(fake.requests).toHaveLength(3);
		clock.now += 30_001;
		await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(fake.requests).toHaveLength(4);
	});

	it("a successful answer resets the failure count", async () => {
		const replies: FakeReply[] = [
			{ status: 500, text: "x" },
			{ status: 500, text: "x" },
		];
		const fake = await service((r) => replies.shift() ?? ok(r));
		const point = await clockedPoint(fake.baseUrl, { now: 0 });
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		replies.push({ status: 500, text: "x" }, { status: 500, text: "x" });
		for (let i = 0; i < 3; i++) await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(fake.requests).toHaveLength(6);
	});

	it("does not follow a redirect to another address", async () => {
		const elsewhere = await service();
		const port = new URL(elsewhere.baseUrl).port;
		const fake = await service(() => ({
			status: 307,
			text: "",
			location: `http://127.0.0.1:${port}/v1/systemone`,
		}));
		const { point } = await enabledDecisionPoint(fake.baseUrl);
		const decision = await point.decide({ question: "tool-risk.v1", input: ASK });
		expect(decision).toMatchObject({ source: "fallback" });
		expect(elsewhere.requests).toHaveLength(0);
	});

	it("sends the key only to the origin it was saved for", async () => {
		const legit = await service();
		const other = await service();
		const { agentDir } = await enabledDecisionPoint(legit.baseUrl);
		const otherPoint = createDecisionPoint({
			agentDir: () => agentDir,
			baseUrl: other.baseUrl,
			fetch: loopbackOnlyFetch,
		});
		expect(await otherPoint.decide({ question: "tool-risk.v1", input: ASK })).toMatchObject({
			reason: "no-key",
		});
		expect((await otherPoint.getSettings()).apiKeySet).toBe(false);
		expect(other.requests).toHaveLength(0);
		await otherPoint.setApiKey(TEST_KEY);
		await otherPoint.decide({ question: "tool-risk.v1", input: ASK });
		expect(other.requests).toHaveLength(1);
	});
});
