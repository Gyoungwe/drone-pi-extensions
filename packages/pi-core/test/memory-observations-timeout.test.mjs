import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	isLocalInferenceEndpoint,
	LOCAL_SUMMARY_TIMEOUT_MS,
	REMOTE_SUMMARY_TIMEOUT_MS,
	resolveSummaryTimeoutMs,
} from "../src/memory/endpoint-timeout.ts";
import { registerObservations } from "../src/memory/observations.ts";
import { FASTBRAIN_DECIDE_TOPIC } from "../src/memory/proposals.ts";

const tempDirs = [];

async function makeTempDir() {
	const dir = await mkdtemp(join(tmpdir(), "pi-core-obs-timeout-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

function createHarness({ cwd, globalMemoryDir, baseUrl, summaryTimeoutMs }) {
	const listeners = new Map();
	const branch = [{ id: "leaf-1", type: "message" }];
	const busListeners = new Map();

	const pi = {
		on: (event, fn) => {
			listeners.set(event, [...(listeners.get(event) ?? []), fn]);
			return () => undefined;
		},
		events: {
			on(topic, fn) {
				const list = busListeners.get(topic) ?? [];
				list.push(fn);
				busListeners.set(topic, list);
				return () => undefined;
			},
			emit(topic, payload) {
				if (topic === FASTBRAIN_DECIDE_TOPIC) {
					payload.answer?.(
						Promise.resolve({
							traceId: "gate-trace-timeout",
							source: "model",
							verdicts: { worthMemory: { value: true, confidence: 0.95 } },
						}),
					);
				}
				for (const fn of busListeners.get(topic) ?? []) fn(payload);
			},
		},
		getSettings: () => ({
			"pi-core": {
				summaryModel: "local-provider/qwen-summary",
				...(summaryTimeoutMs !== undefined ? { summaryTimeoutMs } : {}),
				globalMemoryDir,
			},
		}),
		appendEntry: (customType, data) =>
			branch.push({ id: `entry-${branch.length + 1}`, type: "custom", customType, data }),
		registerCommand: () => undefined,
	};

	const ctx = {
		cwd,
		hasUI: true,
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "sess-timeout", getBranch: () => branch },
		modelRegistry: {
			find: (provider, id) => ({ provider, id, baseUrl }),
			complete: vi.fn(async () => ({
				stopReason: "stop",
				content: JSON.stringify({
					title: "Prefer GRCh38",
					body: "Use GRCh38 reference genome.",
					basis: "user-stated",
					quote: "Always use GRCh38 reference genome",
				}),
			})),
		},
		ui: {
			notify: () => undefined,
			select: vi.fn(async () => undefined),
		},
	};

	registerObservations(pi);
	const fire = async (eventName, payload) => {
		for (const fn of listeners.get(eventName) ?? []) await fn(payload, ctx);
	};
	return { ctx, fire };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 40));

describe("isLocalInferenceEndpoint & resolveSummaryTimeoutMs", () => {
	const localEndpoints = [
		"http://127.0.0.1:11434/v1",
		"http://localhost:8080/v1",
		"http://LOCALHOST:8080/v1",
		"http://[::1]:8080/v1",
		"http://[0:0:0:0:0:0:0:1]:8080/v1",
		"http://[::ffff:127.0.0.1]:8080/v1",
		"http://10.126.126.5:8080/v1",
		"http://192.168.1.50:1234/v1",
		"http://172.16.0.1:8080/v1",
		"http://172.31.255.254:8080/v1",
		"http://100.64.0.1:8080/v1",
		"http://100.127.255.254:8080/v1",
		"https://10.0.0.12:8443/v1",
	];

	for (const url of localEndpoints) {
		it(`treats ${url} as local/LAN endpoint (90_000 ms)`, () => {
			expect(isLocalInferenceEndpoint(url)).toBe(true);
			expect(resolveSummaryTimeoutMs(url)).toBe(LOCAL_SUMMARY_TIMEOUT_MS);
			expect(resolveSummaryTimeoutMs(url)).toBe(90_000);
		});
	}

	const remoteOrSpoofedEndpoints = [
		"https://api.openai.com/v1",
		"https://127.0.0.1.evil.com/v1",
		"https://localhost.attacker.org/v1",
		"https://localhost.attacker.com/v1",
		"https://172.32.0.1/v1",
		"https://172.15.255.255/v1",
		"https://100.63.255.255/v1",
		"https://100.128.0.1/v1",
		"https://192.169.1.1/v1",
		"http://localhost@evil.com/v1",
		"http://[::ffff:172.32.0.1]:8080/v1",
		"file:///localhost/v1",
		"not-a-valid-url",
		"",
		undefined,
		null,
	];

	for (const url of remoteOrSpoofedEndpoints) {
		it(`treats ${String(url)} as remote endpoint (20_000 ms)`, () => {
			expect(isLocalInferenceEndpoint(url)).toBe(false);
			expect(resolveSummaryTimeoutMs(url)).toBe(REMOTE_SUMMARY_TIMEOUT_MS);
			expect(resolveSummaryTimeoutMs(url)).toBe(20_000);
		});
	}

	it("honors explicit positive custom timeout over endpoint default", () => {
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", 45_000)).toBe(45_000);
		expect(resolveSummaryTimeoutMs("http://127.0.0.1:11434/v1", 120_000)).toBe(120_000);
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", 0)).toBe(20_000);
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", -5_000)).toBe(20_000);
		expect(resolveSummaryTimeoutMs("http://127.0.0.1:11434/v1", Number.NaN)).toBe(90_000);
	});

	it("ignores custom timeouts Node timers cannot honour or that abort instantly", () => {
		for (const bad of [0.5, 999, 600_001, 2 ** 31, 3e9, 1e20, Number.POSITIVE_INFINITY, "65000"]) {
			expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", bad)).toBe(20_000);
			expect(resolveSummaryTimeoutMs("http://127.0.0.1:11434/v1", bad)).toBe(90_000);
		}
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", 1_000)).toBe(1_000);
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", 600_000)).toBe(600_000);
		expect(resolveSummaryTimeoutMs("https://api.openai.com/v1", 1_500.9)).toBe(1_500);
	});
});

describe("observations pipeline AbortSignal.timeout integration", () => {
	const cases = [
		{ baseUrl: "http://127.0.0.1:11434/v1", expectedMs: 90_000 },
		{ baseUrl: "http://localhost:8080/v1", expectedMs: 90_000 },
		{ baseUrl: "http://[::1]:8080/v1", expectedMs: 90_000 },
		{ baseUrl: "http://10.126.126.5:8080/v1", expectedMs: 90_000 },
		{ baseUrl: "http://192.168.1.50:1234/v1", expectedMs: 90_000 },
		{ baseUrl: "https://api.openai.com/v1", expectedMs: 20_000 },
		{ baseUrl: "https://127.0.0.1.evil.com/v1", expectedMs: 20_000 },
		{ baseUrl: "https://localhost.attacker.org/v1", expectedMs: 20_000 },
		{ baseUrl: "https://172.32.0.1/v1", expectedMs: 20_000 },
		{ baseUrl: "https://api.openai.com/v1", summaryTimeoutMs: 65_000, expectedMs: 65_000 },
		{ baseUrl: "http://127.0.0.1:11434/v1", summaryTimeoutMs: 3e9, expectedMs: 90_000 },
		{ baseUrl: "https://api.openai.com/v1", summaryTimeoutMs: 1e20, expectedMs: 20_000 },
	];

	for (const testCase of cases) {
		it(`passes ${testCase.expectedMs} ms to AbortSignal.timeout for ${testCase.baseUrl}${testCase.summaryTimeoutMs ? ` (custom=${testCase.summaryTimeoutMs})` : ""}`, async () => {
			const root = await makeTempDir();
			const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
			const h = createHarness({
				cwd: join(root, "proj"),
				globalMemoryDir: join(root, "global"),
				baseUrl: testCase.baseUrl,
				summaryTimeoutMs: testCase.summaryTimeoutMs,
			});

			await h.fire("agent_end", {
				messages: [
					{ role: "user", content: "Always use GRCh38 reference genome in this project." },
					{ role: "assistant", content: "Understood." },
				],
			});
			await h.fire("agent_settled", { aborted: false });
			await flush();

			expect(h.ctx.modelRegistry.complete).toHaveBeenCalledTimes(1);
			expect(timeoutSpy).toHaveBeenCalledWith(testCase.expectedMs);
		});
	}
});
