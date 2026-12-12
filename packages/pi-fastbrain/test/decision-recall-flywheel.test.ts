import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseCalibrationFile, runCalibration } from "../src/decisions/calibration.js";
import {
	CORPUS_DIR_NAME,
	createDecisionCorpusStore,
	parseCorpusJsonl,
} from "../src/decisions/corpus-store.js";
import { createDecisionPoint } from "../src/decisions/decision-point.js";
import { classifyLicenseTier, selectTeacherTrigger } from "../src/decisions/teacher-judge.js";
import { startFakeDecisionService } from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-t860-flywheel-"));
	dirs.push(dir);
	return dir;
}

const boolAns = (value: boolean, confidence = 0.92) => ({
	type: "noul",
	noul: value ? confidence : 1 - confidence,
});

describe("T860: corpus privacy, 0600 permissions & rolling cap", () => {
	it("double-scrubs PEM keys, API keys (sk-/AIza/ghp_), and long Vault bodies; enforces 0700/0600 permissions", async () => {
		const service = await startFakeDecisionService(() => ({
			json: {
				model: "jev-1.14.0",
				answers: {
					needVault: boolAns(true, 0.85),
					needSessionRecall: boolAns(false, 0.88),
					needTemporal: boolAns(false, 0.9),
				},
			},
		}));
		closers.push(service.close);
		const agentDir = makeAgentDir();
		const point = createDecisionPoint({ agentDir: () => agentDir, baseUrl: service.baseUrl });
		await point.setApiKey("sk-test");
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });

		const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAsecretbody\n-----END RSA PRIVATE KEY-----";
		const skKey = "sk-live-secret9876543210abcdef";
		const aizaKey = "AIzaSyD1234567890abcdefghijklmnopqrstuv";
		const ghpKey = "ghp_1234567890abcdefghijklmnopqrstuvwx";
		const akiaKey = "AKIAIOSFODNN7EXAMPLE";
		const bearerJwt =
			"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";
		const credUrl = "https://alice:hunter2secret@api.example.com/v1?api_key=urlsecret999&token=tok888";
		const longVaultTail = "UNIQUE_VAULT_SECRET_TAIL_MARKER_99999";

		await point.decide({
			question: "recall-gate.v1",
			input: {
				request: `Check ${pem} ${skKey} ${aizaKey} ${ghpKey} ${akiaKey} ${bearerJwt} ${credUrl} ${"V".repeat(1400)} ${longVaultTail}`,
				projectTags: `tags ${skKey} ${akiaKey}`,
				hasVault: true,
				undeclaredVaultFullText: "SHOULD_BE_DROPPED_COMPLETELY",
			},
		});

		const corpusDir = join(agentDir, "pi-fastbrain", CORPUS_DIR_NAME);
		const corpusFile = join(corpusDir, "recall-gate.v1.jsonl");
		if (process.platform !== "win32") {
			expect(statSync(corpusDir).mode & 0o777).toBe(0o700);
			expect(statSync(corpusFile).mode & 0o777).toBe(0o600);
		}

		const raw = readFileSync(corpusFile, "utf8");
		const forbidden = [
			"MIIEowIBAAKCAQEAsecretbody",
			skKey,
			aizaKey,
			ghpKey,
			akiaKey,
			"eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
			"hunter2secret",
			"urlsecret999",
			"tok888",
			longVaultTail,
			"SHOULD_BE_DROPPED",
		];
		for (const secret of forbidden) expect(raw).not.toContain(secret);
		expect(String(parseCorpusJsonl(raw)[0]?.input.request).length).toBeLessThanOrEqual(1000);
	});
});

describe("T860: corpus rolling max lines", () => {
	it("appends incrementally under cap without rewriting and trims atomically once cap is exceeded", async () => {
		const agentDir = makeAgentDir();
		const store = createDecisionCorpusStore(() => agentDir, 5);
		const filePath = store.filePathFor("recall-gate.v1");
		const makeEntry = (i: number) => ({
			v: 1 as const,
			traceId: `t-${i}`,
			t: new Date().toISOString(),
			question: "recall-gate.v1" as const,
			input: { request: `req-${i}`, projectTags: "", hasVault: true },
			jev: { model: "jev-1.14.0", source: "model" as const, verdicts: { needVault: [true, 0.9] as const } },
			teacher: null,
			outcome: null,
		});
		await store.append(makeEntry(0));
		const initialInode = statSync(filePath).ino;
		for (let i = 1; i < 5; i += 1) {
			await store.append(makeEntry(i));
		}
		expect(statSync(filePath).ino).toBe(initialInode);
		if (process.platform !== "win32") {
			expect(statSync(filePath).mode & 0o777).toBe(0o600);
		}
		for (let i = 5; i < 8; i += 1) {
			await store.append(makeEntry(i));
		}
		expect(statSync(filePath).ino).not.toBe(initialInode);
		expect((await store.readQuestion("recall-gate.v1")).map((e) => e.traceId)).toEqual([
			"t-3",
			"t-4",
			"t-5",
			"t-6",
			"t-7",
		]);
	});

	it("preserves new entry after a truncated trailing line without newline and tightens pre-existing mode to 0600", async () => {
		const agentDir = makeAgentDir();
		const store = createDecisionCorpusStore(() => agentDir, 10);
		const filePath = store.filePathFor("recall-gate.v1");
		const existingEntry = {
			v: 1 as const,
			traceId: "t-existing",
			t: new Date().toISOString(),
			question: "recall-gate.v1" as const,
			input: { request: "req-existing", projectTags: "", hasVault: true },
			jev: { model: "jev-1.14.0", source: "model" as const, verdicts: { needVault: [true, 0.9] as const } },
			teacher: null,
			outcome: null,
		};
		mkdirSync(dirname(filePath), { recursive: true });
		// Seed a valid line followed by a truncated corrupt trailing line with NO trailing newline and loose 0644 mode.
		writeFileSync(filePath, `${JSON.stringify(existingEntry)}\n{"v":1,"traceId":"truncated`, { mode: 0o644 });
		if (process.platform !== "win32") chmodSync(filePath, 0o644);

		await store.append({ ...existingEntry, traceId: "t-after-corrupt" });
		const entries = await store.readQuestion("recall-gate.v1");
		expect(entries.map((e) => e.traceId)).toEqual(["t-existing", "t-after-corrupt"]);
		if (process.platform !== "win32") {
			expect(statSync(filePath).mode & 0o777).toBe(0o600);
		}
	});
});

describe("T860: licenseTier, teacher triggers, outcome backfill & clean-open export", () => {
	it("classifies licenseTier fail-closed and triggers gray-zone + 10% shadow sampling accurately", () => {
		expect(classifyLicenseTier("ollama/qwen2.5:14b")).toBe("open-weights");
		expect(classifyLicenseTier("qwen2.5:14b")).toBe("open-weights");
		expect(classifyLicenseTier("gemma3:27b")).toBe("open-weights");
		expect(classifyLicenseTier("llama3.3-70b")).toBe("open-weights");
		expect(classifyLicenseTier("deepseek/deepseek-chat")).toBe("open-weights");
		expect(classifyLicenseTier("google/gemma-4-27b")).toBe("open-weights");
		expect(classifyLicenseTier("google/gemini-2.5-pro")).toBe("closed-api");
		expect(classifyLicenseTier("google/unknown-model")).toBe("closed-api");
		expect(classifyLicenseTier("anthropic/claude-sonnet-4")).toBe("closed-api");
		expect(classifyLicenseTier("openai/gpt-5")).toBe("closed-api");
		expect(classifyLicenseTier("openai/o3-mini")).toBe("closed-api");
		expect(classifyLicenseTier("ollama/gpt-4o")).toBe("closed-api");
		expect(classifyLicenseTier("local/claude-proxy")).toBe("closed-api");
		expect(classifyLicenseTier("cohere/command-r")).toBe("closed-api");
		expect(classifyLicenseTier("mystery-vendor/custom-v1")).toBe("closed-api");
		expect(classifyLicenseTier("")).toBe("closed-api");
		expect(classifyLicenseTier("anthropic/claude-sonnet-4", "user-outcome")).toBe("user-outcome");
		expect(
			selectTeacherTrigger({
				decision: { question: "recall-gate.v1", source: "fallback", reason: "low-confidence", verdicts: {} },
				rawMinConfidence: 0.58,
				rng: () => 0.99,
			}),
		).toBe("gray-zone");
		expect(
			selectTeacherTrigger({
				decision: { question: "recall-gate.v1", source: "model", verdicts: {} },
				rng: () => 0.05,
			}),
		).toBe("shadow-10pct");
		expect(
			selectTeacherTrigger({
				decision: { question: "recall-gate.v1", source: "model", verdicts: {} },
				rng: () => 0.5,
			}),
		).toBeUndefined();
	});
});

describe("T860: async teacher judge, outcome backfill & clean-open export", () => {
	it("runs async teacher judge, backfills outcomes by traceId, and excludes hashed private inputs from calibration", async () => {
		let callIdx = 0;
		const service = await startFakeDecisionService(() => {
			callIdx += 1;
			const conf = callIdx === 1 ? 0.55 : 0.91;
			return {
				json: {
					model: "jev-1.14.0",
					answers: {
						needVault: boolAns(true, conf),
						needSessionRecall: boolAns(false, 0.88),
						needTemporal: boolAns(false, 0.9),
					},
				},
			};
		});
		closers.push(service.close);

		const rngSeq = [0.05, 0.85];
		const teacherModels = ["ollama/gemma-4-12b", "anthropic/claude-sonnet-4"];
		const teacherRunner = vi.fn(async () => ({
			model: teacherModels.shift() ?? "anthropic/claude-sonnet-4",
			text: JSON.stringify({
				expected: { needVault: true, needSessionRecall: false, needTemporal: false },
				rationale: "Mentions vault protocol explicitly",
			}),
		}));

		const agentDir = makeAgentDir();
		const point = createDecisionPoint({
			agentDir: () => agentDir,
			baseUrl: service.baseUrl,
			teacherRunner,
			teacherRng: () => rngSeq.shift() ?? 0.99,
		});
		await point.setApiKey("sk-test");
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });

		const d1 = await point.decide({
			question: "recall-gate.v1",
			input: { request: "Gray zone", projectTags: "", hasVault: true },
		});
		await point.decide({
			question: "recall-gate.v1",
			input: { request: "Shadow closed", projectTags: "", hasVault: true },
		});
		const d3 = await point.decide({
			question: "recall-gate.v1",
			input: { request: "Outcome only", projectTags: "", hasVault: true },
		});
		await new Promise((r) => setTimeout(r, 80));

		expect(teacherRunner).toHaveBeenCalledTimes(2);
		expect(
			await point.recordOutcome("recall-gate.v1", d3.traceId ?? "", { calledKnowledgeSearch: true }),
		).toBe(true);
		expect(await point.getCorpusStats()).toEqual({
			total: 3,
			withTeacher: 2,
			withOutcome: 1,
			byQuestion: { "recall-gate.v1": 3 },
		});

		const cleanOut = join(agentDir, "export-clean.jsonl");
		expect((await point.exportCorpus("all", join(agentDir, "export-all.jsonl"))).count).toBe(3);
		expect((await point.exportCorpus("clean-open", cleanOut)).count).toBe(2);

		const cleanEntries = parseCorpusJsonl(readFileSync(cleanOut, "utf8"));
		expect(cleanEntries.map((e) => e.traceId)).toEqual([d1.traceId, d3.traceId]);
		expect(cleanEntries.some((e) => e.teacher?.licenseTier === "closed-api")).toBe(false);

		const calibrationSamples = parseCalibrationFile(readFileSync(cleanOut, "utf8"));
		expect(calibrationSamples).toEqual([]);
		const calReport = await runCalibration(point, calibrationSamples, 1.0);
		expect(calReport).toMatchObject({ passed: false, total: 0, correct: 0 });
		expect((await point.clearCorpus()).cleared).toBe(3);
		expect((await point.getCorpusStats()).total).toBe(0);
	});
});
