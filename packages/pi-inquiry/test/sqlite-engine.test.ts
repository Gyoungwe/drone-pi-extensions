import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtifactRecord, AttemptRecord, FindingRecord, QuestionRecord } from "../src/models.js";
import { decisionRecord, InquiryService } from "../src/service.js";
import { createInquirySqliteEngine } from "../src/sqlite-engine.js";
import { createReadOnlyInquirySqliteEngine } from "../src/sqlite-readonly-engine.js";
import { SqliteInquiryStorage } from "../src/storage.js";
import type { InquiryStorage } from "../src/storage-contract.js";

const date = "2026-10-28T00:00:00.000Z";
const projectId = "project-1";
const engine = createInquirySqliteEngine();
const readOnlyEngine = createReadOnlyInquirySqliteEngine();
const roots: string[] = [];
const stores: InquiryStorage[] = [];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date(date));
});

afterEach(async () => {
	vi.useRealTimers();
	await Promise.all(stores.splice(0).map((store) => store.close?.()));
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function temporary() {
	const root = await mkdtemp(join(tmpdir(), "inquiry-sqlite-contract-"));
	roots.push(root);
	return root;
}

function artifact(overrides: Partial<ArtifactRecord> = {}): ArtifactRecord {
	return {
		id: "source",
		schemaVersion: 2,
		projectId,
		location: "local",
		path: "runs/test/output.tsv",
		bytes: 10,
		sha256: "a".repeat(64),
		source: { kind: "run", id: "run-1" },
		purpose: "deliverable",
		status: "valid",
		parentIds: [],
		runId: "run-1",
		sessionId: "actual-fixture-session",
		turn: 1,
		runProvenance: { workflow: "synthetic" },
		createdAt: date,
		updatedAt: date,
		...overrides,
	};
}

function question(overrides: Partial<QuestionRecord> = {}): QuestionRecord {
	return {
		id: "question",
		schemaVersion: 2,
		projectId,
		kind: "hypothesis",
		statement: "Synthetic question",
		competingExplanations: [],
		testsDone: [],
		testsPlanned: [],
		status: "open",
		proposer: "user",
		priority: 1,
		createdAt: date,
		updatedAt: date,
		...overrides,
	};
}

function makeAttempt(): AttemptRecord {
	return {
		id: "attempt",
		schemaVersion: 2,
		projectId,
		hypothesisIds: ["question"],
		codeFingerprint: "synthetic-code",
		parameters: { workflow: "synthetic" },
		artifactIds: ["source"],
		outcome: "succeeded",
		enteredReport: false,
		startedAt: date,
		finishedAt: date,
	};
}

function makeFinding(): FindingRecord {
	return {
		id: "finding",
		schemaVersion: 2,
		projectId,
		statement: "Synthetic observation",
		values: [{ metric: "count", value: 1 }],
		conditions: [],
		artifactIds: ["source"],
		label: "exploratory",
		robustness: { attemptCount: 1, consistentCount: 1, grade: "unknown" },
		hypothesisIds: ["question"],
		reviewStatus: "unreviewed",
		createdAt: date,
		updatedAt: date,
	};
}

async function open(kind: "file" | "engine") {
	const store =
		kind === "file"
			? new SqliteInquiryStorage(projectId, join(await temporary(), "ledger.sqlite"))
			: engine.open(projectId);
	stores.push(store);
	return store;
}

async function exercise(store: InquiryStorage) {
	const service = new InquiryService(store);
	await service.recordArtifact(artifact());
	await service.recordArtifact(artifact({ id: "child", path: "runs/test/child.tsv", parentIds: ["source"] }));
	await service.recordQuestion(question());
	await service.recordAttempt(makeAttempt());
	await service.recordFinding(makeFinding());
	const decision = decisionRecord({
		id: "decision",
		projectId,
		kind: "task-authorization",
		summary: "Synthetic approved test",
		basis: ["synthetic-contract"],
		affectedArtifactIds: ["source"],
		createdAt: date,
	});
	await service.recordDecision(decision);
	await service.revokeDecision(decision.id, "Explicit fixture revocation", date);
	expect((await store.artifacts.get("child"))?.status).toBe("pending-review");
	await service.confirmDecision(decision.id, "Explicit fixture human review", date);
	await service.recordDecision(decision);
	expect((await service.listDecisions())[0]?.status).toBe("revoked");
	service.setRerunHandler(async () => ({ jobId: "synthetic-job" }));
	const submitted = await service.rerunArtifact("source");
	expect(submitted.status).toBe("submitted");
	const [rerun] = await service.pendingReruns();
	if (!rerun) throw new Error("Expected a pending rerun");
	await service.markRerunRunning(rerun.id);
	expect((await service.completeRerun(rerun.id, { artifact: artifact() }))?.status).toBe("reproduced");
	return {
		snapshot: await service.snapshot(),
		projection: await service.readOnlyState(),
		provenance: await service.artifactProvenance("source"),
		cleanup: await service.cleanupDryRun(),
	};
}

for (const kind of ["file", "engine"] as const) {
	describe(`${kind} canonical Inquiry contract`, () => {
		it("retains lineage, decisions, human review, provenance, rerun and all six ledgers", async () => {
			const result = await exercise(await open(kind));
			expect(result.snapshot).toMatchObject({
				schemaVersion: 2,
				projectId,
				questions: [{ id: "question" }],
				findings: [{ id: "finding" }],
				attempts: [{ id: "attempt" }],
				decisions: [{ status: "revoked" }],
				reruns: [{ status: "reproduced" }],
			});
			expect(result.provenance?.reproducibility).toBe("reproducible");
		});

		it("rolls back invalid domain writes while a later legitimate transaction still succeeds", async () => {
			const store = await open(kind);
			const service = new InquiryService(store);
			await service.recordArtifact(artifact());
			const before = await store.snapshot();
			await expect(service.recordArtifact(artifact({ id: "invalid", path: "../outside" }))).rejects.toThrow(
				"safe project-relative",
			);
			expect(await store.snapshot()).toEqual(before);
			await service.recordQuestion(question());
			expect((await store.snapshot()).revision).toBe(before.revision + 1);
		});
	});
}

it("produces identical domain state from file-backed and engine-managed node:sqlite adapters", async () => {
	expect(await exercise(await open("engine"))).toEqual(await exercise(await open("file")));
});

it("exports self-contained SQLite bytes, reopens after export and reads cleanly via read-only engine", async () => {
	const store = engine.open(projectId);
	stores.push(store);
	await exercise(store);
	const bytes = await store.exportBytes();
	expect(Buffer.from(bytes.subarray(0, 16)).toString()).toBe("SQLite format 3\0");
	expect(bytes[18]).toBe(1);
	expect(bytes[19]).toBe(1);
	await store.questions.put(question({ id: "after-export" }));
	const updated = await store.exportBytes();
	const reopened = engine.open(projectId, updated);
	stores.push(reopened);
	expect(await reopened.snapshot()).toEqual(await store.snapshot());
	const dir = await temporary();
	const path = join(dir, "ledger.sqlite");
	await writeFile(path, updated);
	const roMeta = readOnlyEngine.inspect({ filePath: path });
	expect(roMeta).toMatchObject({ projectId, schemaVersion: 2 });
	const roStore = readOnlyEngine.open(projectId, { filePath: path });
	stores.push(roStore);
	expect(await roStore.snapshot()).toEqual(await store.snapshot());
	expect(await readdir(dir)).toEqual(["ledger.sqlite"]);
	const fileStore = new SqliteInquiryStorage(projectId, path);
	stores.push(fileStore);
	expect(await fileStore.snapshot()).toEqual(await store.snapshot());
});

function seed(path: string, sql: string) {
	execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			"import{DatabaseSync}from'node:sqlite';import{readFileSync}from'node:fs';const db=new DatabaseSync(process.argv[1]);db.exec(readFileSync(0,'utf8'));db.close();",
			path,
		],
		{ input: sql },
	);
}

it("migrates a real schema v1 snapshot without changing original bytes and reads v1 via read-only engine", async () => {
	const path = join(await temporary(), "legacy.sqlite");
	seed(
		path,
		`CREATE TABLE inquiry_meta(project_id TEXT PRIMARY KEY NOT NULL,schema_version INTEGER NOT NULL CHECK(schema_version=1),revision INTEGER NOT NULL,updated_at TEXT NOT NULL);INSERT INTO inquiry_meta VALUES('project-1',1,0,'${date}');CREATE TABLE artifacts(id TEXT PRIMARY KEY NOT NULL,project_id TEXT NOT NULL,payload TEXT NOT NULL,updated_at TEXT NOT NULL);INSERT INTO artifacts VALUES('source','project-1','${JSON.stringify(artifact({ schemaVersion: 1 })).replaceAll("'", "''")}','${date}');`,
	);
	const original = await readFile(path);
	const originalHash = createHash("sha256").update(original).digest("hex");
	const roStore = readOnlyEngine.open(projectId, { filePath: path });
	stores.push(roStore);
	expect(await roStore.snapshot()).toMatchObject({
		schemaVersion: 2,
		artifacts: [{ id: "source", schemaVersion: 1 }],
		decisions: [],
		reruns: [],
	});
	const migrated = engine.open(projectId, original);
	stores.push(migrated);
	expect(await migrated.snapshot()).toEqual(await roStore.snapshot());
	expect(
		createHash("sha256")
			.update(await readFile(path))
			.digest("hex"),
	).toBe(originalHash);
	const exported = await migrated.exportBytes();
	const nextPath = join(await temporary(), "migrated.sqlite");
	await writeFile(nextPath, exported);
	const fileStore = new SqliteInquiryStorage(projectId, nextPath);
	stores.push(fileStore);
	expect(await fileStore.snapshot()).toEqual(await migrated.snapshot());
});

for (const invalid of ["mixed", "empty", "unknown-schema"] as const) {
	it(`rejects ${invalid} metadata in both engines without adopting the first row`, async () => {
		const path = join(await temporary(), "invalid.sqlite");
		seed(
			path,
			`CREATE TABLE inquiry_meta(project_id TEXT PRIMARY KEY,schema_version INTEGER,revision INTEGER,updated_at TEXT);${invalid === "empty" ? "" : `INSERT INTO inquiry_meta VALUES('project-1',${invalid === "unknown-schema" ? 99 : 2},0,'${date}');`}${invalid === "mixed" ? `INSERT INTO inquiry_meta VALUES('other-project',2,0,'${date}');` : ""}`,
		);
		const bytes = await readFile(path);
		const hash = createHash("sha256").update(bytes).digest("hex");
		expect(() => engine.open(projectId, bytes)).toThrow(/metadata/);
		expect(() => readOnlyEngine.open(projectId, { filePath: path })).toThrow(/metadata/);
		expect(() => new SqliteInquiryStorage(projectId, path)).toThrow(/metadata/);
		expect(
			createHash("sha256")
				.update(await readFile(path))
				.digest("hex"),
		).toBe(hash);
	});
}

it("keeps a multi-megabyte synthetic DB in the same format for bounded binary-port fixtures", async () => {
	const store = engine.open(projectId);
	stores.push(store);
	await new InquiryService(store).recordQuestion(
		question({ statement: `synthetic ${"x".repeat(3 * 1024 * 1024)}` }),
	);
	const bytes = await store.exportBytes();
	expect(bytes.length).toBeGreaterThan(3 * 1024 * 1024);
	expect(bytes.length).toBeLessThan(4 * 1024 * 1024);
	const reopened = engine.open(projectId, bytes);
	stores.push(reopened);
	expect((await reopened.questions.get("question"))?.statement.length).toBe(3 * 1024 * 1024 + 10);
});

it("handles special URI characters, rejects active WAL sidecars and enforces strict read-only semantics", async () => {
	const store = engine.open(projectId);
	stores.push(store);
	await store.questions.put(question({ id: "special-q" }));
	const bytes = await store.exportBytes();
	const specialDir = join(await temporary(), "dir #1 ?a=2 %23 中文");
	await mkdir(specialDir, { recursive: true });
	const specialPath = join(specialDir, "ledger#?%20.sqlite");
	await writeFile(specialPath, bytes);
	expect(readOnlyEngine.inspect({ filePath: specialPath })).toMatchObject({ projectId, schemaVersion: 2 });
	const roSpecial = readOnlyEngine.open(projectId, { filePath: specialPath });
	stores.push(roSpecial);
	expect((await roSpecial.snapshot()).questions.map((item) => item.id)).toEqual(["special-q"]);
	await expect(roSpecial.questions.put(question({ id: "ro-write" }))).rejects.toThrow("read-only");
	await expect(roSpecial.factProjection().commit({})).rejects.toThrow("read-only");
	expect(await readdir(specialDir)).toEqual(["ledger#?%20.sqlite"]);

	const walPath = join(await temporary(), "active-wal.sqlite");
	const live = new SqliteInquiryStorage(projectId, walPath);
	stores.push(live);
	await live.questions.put(question({ id: "in-wal" }));
	expect(() => readOnlyEngine.inspect({ filePath: walPath })).toThrow(/active SQLite sidecar/);
	expect(() => readOnlyEngine.open(projectId, { filePath: walPath })).toThrow(/active SQLite sidecar/);

	expect(() => readOnlyEngine.open(projectId, bytes)).toThrow(/requires a file path/);
	expect(() => readOnlyEngine.open(projectId, { filePath: "   " })).toThrow(/requires a file path/);
	expect(() => readOnlyEngine.inspect({ filePath: "   " })).toThrow(/requires a file path/);
	const missingDir = await temporary();
	expect(() => readOnlyEngine.open(projectId, { filePath: join(missingDir, "missing.sqlite") })).toThrow();
	expect(await readdir(missingDir)).toEqual([]);

	const emptyRo = readOnlyEngine.open(projectId);
	stores.push(emptyRo);
	expect((await emptyRo.snapshot()).revision).toBe(0);
	await expect(emptyRo.questions.put(question({ id: "empty-ro-write" }))).rejects.toThrow("read-only");
	await expect(emptyRo.factProjection().commit({})).rejects.toThrow("read-only");
});

it("exports file-backed WAL databases back to DELETE mode and serializes concurrent close/exportBytes", async () => {
	const initial = engine.open(projectId);
	stores.push(initial);
	await initial.questions.put(question({ id: "q1" }));
	const bytes1 = await initial.exportBytes();

	expect(() => engine.open(projectId, { filePath: "/tmp/unused.sqlite" })).toThrow(/requires bytes/);

	const reopened = engine.open(projectId, bytes1);
	await reopened.questions.put(question({ id: "q2" }));
	const [exported, snap] = await Promise.all([reopened.exportBytes(), reopened.snapshot()]);
	expect(exported[18]).toBe(1);
	expect(exported[19]).toBe(1);
	expect(snap.questions.map((item) => item.id)).toEqual(["q1", "q2"]);

	const pendingExport = reopened.exportBytes();
	const firstClose = reopened.close();
	const secondClose = reopened.close();
	let firstDone = false;
	void firstClose.then(() => {
		firstDone = true;
	});
	await secondClose;
	expect(firstDone).toBe(true);
	await expect(pendingExport).resolves.toBeInstanceOf(Uint8Array);
	await expect(reopened.exportBytes()).rejects.toThrow(/closed/);
});
