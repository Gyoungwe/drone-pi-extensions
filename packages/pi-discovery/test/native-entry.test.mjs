import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { call, exists, journal, legacy, tools } from "./native-fixture.mjs";

test("reads legacy runs/.drone-discovery in place and moves it with the first full-entry call", async () => {
	const root = await mkdtemp(join(tmpdir(), "discovery-native-legacy-"));
	const registered = await tools({ leaseDirectory: join(root, "leases") });
	try {
		await mkdir(legacy(root), { recursive: true });
		const plans = '[{"id":"legacy-plan","projectId":"legacy-project"}]\n';
		await writeFile(join(legacy(root), "plans.json"), plans);
		const listed = await call(registered, "discovery_list_records", root, { journal: "plans" });
		assert.equal(listed.details.records[0].id, "legacy-plan");
		assert.equal(await exists(journal(root)), false);
		await assert.rejects(
			call(
				registered,
				"discovery_bind_workspace",
				root,
				{ acknowledgeExistingData: true },
				{ isProjectTrusted: () => false },
			),
			/trust this project/,
		);
		assert.equal(await readFile(join(legacy(root), "plans.json"), "utf8"), plans);
		const bound = await call(registered, "discovery_bind_workspace", root, { acknowledgeExistingData: true });
		assert.equal(bound.details.readiness, "bound");
		assert.equal(await exists(legacy(root)), false);
		assert.equal(await readFile(join(journal(root), "plans.json"), "utf8"), plans);
		const binding = JSON.parse(await readFile(join(journal(root), "workspace-binding.json"), "utf8"));
		assert.equal(binding.projectId, "legacy-project");
	} finally {
		await registered.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

test("records Inquiry entries over pi-inquiry:record and says so when nobody answers", async () => {
	const root = await mkdtemp(join(tmpdir(), "discovery-native-inquiry-"));
	const requests = [];
	const bus = {
		answer: true,
		emit(channel, data) {
			requests.push({ channel, data });
			if (this.answer) data.reply(Promise.resolve({ v: 1, projectId: "inquiry-project" }));
		},
	};
	const registered = await tools({ leaseDirectory: join(root, "leases") }, bus);
	try {
		const bound = await call(registered, "discovery_bind_workspace", root, {
			acknowledgeExistingData: false,
		});
		const projectId = bound.details.roots[0].binding.projectId;
		const input = {
			projectId,
			questionId: "q1",
			statement: "Does batch explain it?",
			prior: { direction: "unknown", recordedAt: new Date().toISOString() },
			explanations: ["technical", "biological", "sampling"].map((kind) => ({
				id: `explanation-${kind}`,
				statement: `A ${kind} cause explains the shift`,
				kind,
				plausibility: 0.3,
				testIds: [],
			})),
			testsPlanned: [],
			attemptId: "a1",
		};
		await call(registered, "discovery_record_inquiry", root, input);
		assert.deepEqual(
			requests.map(({ channel, data }) => [channel, data.v, data.kind]),
			[
				["pi-inquiry:record", 1, "question"],
				["pi-inquiry:record", 1, "attempt"],
			],
		);
		assert.equal("context" in requests[0].data, false);
		bus.answer = false;
		await assert.rejects(call(registered, "discovery_record_inquiry", root, input), /Inquiry is not loaded/);
	} finally {
		await registered.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

test("runs kernels through the compute_sandbox_run tool when the harness registers it", async () => {
	const root = await mkdtemp(join(tmpdir(), "discovery-native-remote-"));
	const registered = await tools({ leaseDirectory: join(root, "leases"), container: { runtime: "docker" } });
	const nested = [];
	const remote = {
		tools: [{ name: "compute_sandbox_run" }],
		executeTool: async (name, args) => {
			nested.push([name, args]);
			return {
				isError: false,
				result: {
					content: [],
					details: {
						v: 1,
						exitCode: 0,
						outputs: [{ text: "42", contentKind: "summary", classification: "public" }],
						durationMs: 5,
						producedBytes: 2,
					},
				},
			};
		},
	};
	try {
		await call(registered, "discovery_bind_workspace", root, { acknowledgeExistingData: false }, remote);
		const environment = await call(registered, "discovery_execution_environment", root, {}, remote);
		assert.equal(environment.details.remote, "compute_sandbox_run");
		const image = `sha256:${"a".repeat(64)}`;
		await call(
			registered,
			"discovery_create_kernel",
			root,
			{ sessionId: "k1", runDirectory: "runs/k1", language: "python", image, dataClassification: "public" },
			remote,
		);
		const executed = await call(
			registered,
			"discovery_execute_kernel",
			root,
			{ sessionId: "k1", code: "print(42)" },
			remote,
		);
		assert.equal(nested.length, 1);
		assert.deepEqual(
			[nested[0][0], nested[0][1].v, nested[0][1].image, nested[0][1].code],
			["compute_sandbox_run", 1, image, "print(42)"],
		);
		assert.match(JSON.stringify(executed.details.execution), /42/);
	} finally {
		await registered.dispose();
		await rm(root, { recursive: true, force: true });
	}
});
