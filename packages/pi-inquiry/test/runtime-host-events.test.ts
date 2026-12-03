import { expect, vi } from "vitest";
import { InquiryEventProjector } from "../src/event-projection.js";
import { HOST_EVENT_TOPICS, InquiryHostEventBuffer } from "../src/host-topics.js";
import type { RuntimePorts } from "../src/ports.js";
import { createInquiryRuntimeWithEngine } from "../src/runtime.js";
import { InquiryService } from "../src/service.js";
import { hostBus } from "./helpers/host-bus.js";
import { it as base, projectId, question } from "./helpers/ledger-owner-fixture.js";

const at = "2026-10-28T00:00:00.000Z";
const digest = "a".repeat(64);
const topic = (name: string) => `pi-inquiry:host.${name}`;
const compute = {
	id: "host-compute",
	jobId: "compute-job",
	type: "collected" as const,
	at,
	status: "succeeded",
	projectId: ` ${projectId}/ `,
	lineage: { run: "transport-only" },
	artifacts: [
		{
			id: "compute-artifact",
			path: "runs/compute.tsv",
			bytes: 3,
			sha256: digest,
			kind: "output",
			symlink: false,
		},
	],
};
const task = {
	id: "host-task",
	taskId: "task-1",
	status: "succeeded" as const,
	at,
	projectId,
	manifest: {
		entries: [{ id: "task-artifact", path: "runs/task.tsv", size: 4, sha256: digest, kind: "task-output" }],
	},
};
const local = {
	id: "host-local",
	projectId,
	toolName: "node",
	startedAt: at,
	finishedAt: at,
	codeFingerprint: "fingerprint",
	parameters: {},
	runProvenance: {},
	outcome: "succeeded" as const,
	at,
};
const decision = {
	id: "host-decision",
	kind: "workflow-repair" as const,
	summary: "Repair workflow inputs",
	basis: ["run:compute-job"],
	at,
	projectId,
};

async function startRuntime(
	engine: Parameters<typeof createInquiryRuntimeWithEngine>[1],
	ports: RuntimePorts,
	signal: AbortSignal,
) {
	const bus = hostBus(),
		hostEvents = new InquiryHostEventBuffer(),
		facts = vi.fn(),
		capabilities = { call: vi.fn(ports.call) };
	hostEvents.subscribe(bus);
	const runtime = await createInquiryRuntimeWithEngine(
		{ signal, capabilities, hostEvents, onHostFacts: facts },
		engine,
	);
	return {
		bus,
		facts,
		hostEvents,
		capabilities,
		read: (input: { action: "status" } | { action: "snapshot" }) => runtime.read(input),
		record: (id: string, callSignal = signal) =>
			runtime.write({ action: "recordQuestion", record: question(id) }, callSignal),
		dispose: async () => {
			hostEvents.dispose();
			await runtime.dispose();
		},
	};
}

type Runtime = Awaited<ReturnType<typeof startRuntime>>;
const test = base.extend<{ start: (ports?: RuntimePorts) => Promise<Runtime> }>({
	start: async ({ ledger }, use) => {
		const runtimes: Runtime[] = [];
		try {
			await use(async (ports) => {
				const runtime = await startRuntime(ledger.engine, ports ?? ledger.ports, ledger.controller.signal);
				runtimes.push(runtime);
				return runtime;
			});
		} finally {
			for (const runtime of runtimes.reverse()) await runtime.dispose();
		}
	},
});

function hostStatus(value: unknown) {
	return (
		value as {
			hostEvents: { subscribed: boolean; pending: number; overflowed: boolean; droppedMalformed: number };
		}
	).hostEvents;
}

function normalizeProjectId(value: string | undefined) {
	const trimmed = (value ?? "").trim();
	return trimmed === "/" ? trimmed : trimmed.replace(/[\\/]+$/u, "");
}

test("subscribes to the four pi-inquiry host topics and stays passive until a ledger write", async ({
	ledger,
	start,
}) => {
	const runtime = await start();
	expect(runtime.bus.channels().sort()).toEqual([...HOST_EVENT_TOPICS].sort());
	const before = runtime.capabilities.call.mock.calls.length;
	runtime.bus.emit(topic("compute"), { v: 1, event: compute });
	runtime.bus.emit(topic("task-terminal"), { v: 1, event: task });
	runtime.bus.emit(topic("local-execution"), { v: 1, event: local });
	runtime.bus.emit(topic("decision"), { v: 1, event: decision });
	expect(runtime.capabilities.call).toHaveBeenCalledTimes(before);
	expect(hostStatus(await runtime.read({ action: "status" }))).toMatchObject({
		subscribed: true,
		pending: 4,
	});
	await runtime.record("written");
	expect(hostStatus(await runtime.read({ action: "status" })).pending).toBe(0);
	expect(runtime.facts).toHaveBeenCalledWith(projectId, [
		{ topic: topic("compute"), id: compute.id },
		{ topic: topic("task-terminal"), id: task.id },
		{ topic: topic("local-execution"), id: local.id },
		{ topic: topic("decision"), id: decision.id },
	]);
	const actual = ((await runtime.read({ action: "snapshot" })) as { value: unknown }).value;
	const storage = ledger.engine.open(projectId),
		service = new InquiryService(storage),
		projector = new InquiryEventProjector(storage, service, (value) => normalizeProjectId(value ?? ""));
	try {
		await service.recordQuestion(question("original"));
		await projector.recordComputeEvent(compute);
		await projector.recordTaskTerminal(task);
		await projector.recordLocalExecution(local);
		await projector.recordDecision(decision);
		await service.recordQuestion(question("written"));
		expect(actual).toEqual({
			...(await service.readOnlyState()),
			attempts: (await service.snapshot()).attempts,
		});
	} finally {
		await storage.close();
	}
});

test("ignores unknown payload versions, isolates projects and drops malformed events", async ({ start }) => {
	const runtime = await start();
	runtime.bus.emit(topic("compute"), { v: 2, event: compute });
	runtime.bus.emit(topic("compute"), compute);
	runtime.bus.emit(topic("compute"), { v: 1, event: compute });
	runtime.bus.emit(topic("compute"), {
		v: 1,
		event: { ...compute, id: "other-project", jobId: "other-job", projectId: "another-project" },
	});
	runtime.bus.emit(topic("compute"), { v: 1, event: { ...compute, projectId: undefined } });
	expect(hostStatus(await runtime.read({ action: "status" }))).toMatchObject({
		pending: 1,
		droppedMalformed: 1,
	});
	await runtime.record("written");
	expect(runtime.facts).toHaveBeenCalledOnce();
	runtime.bus.emit(topic("compute"), { v: 1, event: compute });
	expect(hostStatus(await runtime.read({ action: "status" })).pending).toBe(0);
});

test("keeps buffered events when the ledger write fails and projects them on the next write", async ({
	ledger,
	start,
}) => {
	let failReserve = true;
	const runtime = await start({
		async call(name, input, signal) {
			if (name === "state.reserve" && failReserve) {
				failReserve = false;
				throw new Error("CAS conflict");
			}
			return ledger.ports.call(name, input, signal);
		},
	});
	runtime.bus.emit(topic("compute"), { v: 1, event: compute });
	runtime.bus.emit(topic("decision"), { v: 1, event: decision });
	await expect(runtime.record("first")).rejects.toThrow("CAS conflict");
	expect(hostStatus(await runtime.read({ action: "status" })).pending).toBe(2);
	expect(runtime.facts).not.toHaveBeenCalled();
	await runtime.record("second");
	expect(hostStatus(await runtime.read({ action: "status" })).pending).toBe(0);
	expect(runtime.facts).toHaveBeenCalledOnce();
});

test("bounds the buffer by count and by serialized bytes", async ({ start }) => {
	const runtime = await start();
	for (let index = 1; index <= 257; index++)
		runtime.bus.emit(topic("compute"), { v: 1, event: { ...compute, id: `compute-${index}` } });
	runtime.bus.emit(topic("compute"), { v: 1, event: { ...compute, type: "unknown" } });
	expect(hostStatus(await runtime.read({ action: "status" }))).toMatchObject({
		pending: 256,
		overflowed: true,
		droppedMalformed: 1,
	});
	const bytes = await start();
	const oversized = {
		...compute,
		artifacts: Array.from({ length: 256 }, (_, index) => ({
			id: `large-${index}`,
			path: "x".repeat(4096),
			bytes: 1,
			sha256: digest,
		})),
	};
	bytes.bus.emit(topic("compute"), { v: 1, event: oversized });
	expect(hostStatus(await bytes.read({ action: "status" }))).toMatchObject({ pending: 0, overflowed: true });
});

test("re-subscribing replaces the listeners and dispose removes them", async ({ start }) => {
	const runtime = await start();
	runtime.hostEvents.subscribe(runtime.bus);
	expect(runtime.bus.unsubscribed.sort()).toEqual([...HOST_EVENT_TOPICS].sort());
	expect(runtime.bus.channels()).toHaveLength(4);
	runtime.hostEvents.dispose();
	expect(runtime.bus.channels()).toEqual([]);
	runtime.bus.emit(topic("decision"), { v: 1, event: decision });
	expect(hostStatus(await runtime.read({ action: "status" }))).toMatchObject({
		subscribed: false,
		pending: 0,
	});
});

test("buffers a deep-frozen copy that a later listener cannot change", () => {
	const bus = hostBus();
	const buffer = new InquiryHostEventBuffer();
	buffer.subscribe(bus);
	const event = structuredClone(compute);
	bus.on(topic("compute"), () => {
		event.artifacts[0].path = "runs/tampered.tsv";
	});
	bus.emit(topic("compute"), { v: 1, event });
	const [buffered] = Reflect.get(buffer, "pending") as { payload: { artifacts: { path: string }[] } }[];
	expect(buffered?.payload.artifacts[0]?.path).toBe("runs/compute.tsv");
	expect(Object.isFrozen(buffered?.payload.artifacts[0])).toBe(true);
	buffer.dispose();
});
