import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	CORPUS_DIR_NAME,
	createDecisionCorpusStore,
	parseCorpusJsonl,
} from "../src/decisions/corpus-store.js";
import { createDecisionPoint } from "../src/decisions/decision-point.js";
import type { DecisionQuestionId } from "../src/decisions/questions.js";
import { startFakeDecisionService } from "./decision-fake-server.js";

const closers: (() => Promise<void>)[] = [];
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(closers.splice(0).map((close) => close()));
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "drone-t860-security-"));
	dirs.push(dir);
	return dir;
}

const mkEntry = (traceId: string, request: string) => ({
	v: 1 as const,
	traceId,
	t: new Date().toISOString(),
	question: "recall-gate.v1" as const,
	input: { request, projectTags: "", hasVault: true },
	jev: { model: "jev-1.14.0", source: "model" as const, verdicts: { needVault: [true, 0.9] as const } },
	teacher: null,
	outcome: null,
});

describe("T860: corpus security boundaries & /tmp export", () => {
	it("blocks path traversal question ids and exports safely to /tmp without parent chmod", async () => {
		const agentDir = makeAgentDir();
		const store = createDecisionCorpusStore(() => agentDir, 20);
		const badId = "../outside-escape" as unknown as DecisionQuestionId;
		expect(() => store.filePathFor(badId)).toThrow(/Invalid decision question id/);
		expect(() =>
			store.append({
				v: 1,
				traceId: "bad",
				t: new Date().toISOString(),
				question: badId,
				input: {},
				jev: { model: "jev-1.14.0", source: "model", verdicts: {} },
				teacher: null,
				outcome: null,
			}),
		).toThrow(/Invalid decision question id/);
		await store.append(mkEntry("tmp-1", "export me"));
		const tmpExport = join(
			process.platform === "win32" ? tmpdir() : "/tmp",
			`drone-t860-export-${Date.now()}-${Math.random().toString(16).slice(2)}.jsonl`,
		);
		try {
			const res = await store.exportToFile("all", tmpExport);
			expect(res.count).toBe(1);
			if (process.platform !== "win32") {
				expect(statSync(tmpExport).mode & 0o777).toBe(0o600);
			}
		} finally {
			rmSync(tmpExport, { force: true });
		}
	});
});

describe("T860: corpus concurrent writes & clear barrier", () => {
	it("serializes concurrent appends, merges outcome patches, and prevents clear() resurrection races", async () => {
		const agentDir = makeAgentDir();
		const store = createDecisionCorpusStore(() => agentDir, 20);
		await Promise.all(Array.from({ length: 12 }, (_, i) => store.append(mkEntry(`race-${i}`, `req-${i}`))));
		expect(await store.readQuestion("recall-gate.v1")).toHaveLength(12);
		await store.patchByTraceId("recall-gate.v1", "race-0", {
			outcome: { licenseTier: "user-outcome", calledKnowledgeSearch: true },
		});
		await store.patchByTraceId("recall-gate.v1", "race-0", {
			outcome: { licenseTier: "user-outcome", userAction: "accepted" },
		});
		expect((await store.readQuestion("recall-gate.v1"))[0]?.outcome).toMatchObject({
			licenseTier: "user-outcome",
			calledKnowledgeSearch: true,
			userAction: "accepted",
		});
		await Promise.all([
			store.append(mkEntry("pre-clear", "before")),
			store.clear(),
			store.append(mkEntry("post-clear", "after")),
		]);
		expect((await store.readQuestion("recall-gate.v1")).map((e) => e.traceId)).toEqual(["post-clear"]);
	});
});

describe("T860: clean-open fail-closed & hot-path fault isolation", () => {
	it("strips closed-api and unknown-tier teachers in clean-open export", async () => {
		const agentDir = makeAgentDir();
		const store = createDecisionCorpusStore(() => agentDir);
		await store.append({
			...mkEntry("closed-with-outcome", "Keep outcome only"),
			teacher: {
				model: "openai/gpt-5",
				trigger: "shadow-10pct",
				licenseTier: "closed-api",
				expected: { needVault: true },
				rationale: "Closed teacher must be stripped",
			},
			outcome: { licenseTier: "user-outcome", calledKnowledgeSearch: true },
		});
		await store.append({
			...mkEntry("corrupt-tier-no-outcome", "Drop untrusted tier"),
			teacher: {
				model: "mystery/unknown",
				trigger: "gray-zone",
				licenseTier: "unrecognized" as never,
				expected: { needVault: true },
				rationale: "Untrusted tier must fail closed",
			},
			outcome: null,
		});
		const cleanFile = join(agentDir, "clean-only.jsonl");
		expect((await store.exportToFile("clean-open", cleanFile)).count).toBe(1);
		const rawClean = readFileSync(cleanFile, "utf8");
		expect(rawClean).not.toContain("closed-api");
		expect(rawClean).not.toContain("openai/gpt-5");
		expect(rawClean).not.toContain("corrupt-tier-no-outcome");
		const [kept] = parseCorpusJsonl(rawClean);
		expect(kept?.teacher).toBeNull();
		expect(kept?.outcome?.calledKnowledgeSearch).toBe(true);
	});

	it("isolates corpus write errors from the decide() hot path", async () => {
		const blockedAgentDir = makeAgentDir();
		const service = await startFakeDecisionService(() => ({
			json: {
				model: "jev-1.14.0",
				answers: {
					needVault: { type: "noul", noul: 0.9 },
					needSessionRecall: { type: "noul", noul: 0.1 },
					needTemporal: { type: "noul", noul: 0.1 },
				},
			},
		}));
		closers.push(service.close);
		const point = createDecisionPoint({ agentDir: () => blockedAgentDir, baseUrl: service.baseUrl });
		await point.setApiKey("sk-test");
		await point.saveSettings({ enabled: true, corpusCaptureEnabled: true });
		writeFileSync(join(blockedAgentDir, "pi-fastbrain", CORPUS_DIR_NAME), "not-a-directory");
		const decision = await point.decide({
			question: "recall-gate.v1",
			input: { request: "Still succeeds", projectTags: "", hasVault: true },
		});
		expect(decision.source).toBe("model");
		expect(decision.verdicts.needVault?.value).toBe(true);
	});
});
