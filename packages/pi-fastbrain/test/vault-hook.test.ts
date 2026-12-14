import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenVault } from "../src/decisions/vault-hook.js";

interface ReadRequest {
	v: number;
	query: string;
	input: unknown;
	cwd: string;
	reply: (work: Promise<unknown>) => void;
}

function createEventBus() {
	const listeners = new Map<string, Set<(payload: unknown) => void>>();
	return {
		on(topic: string, fn: (payload: unknown) => void) {
			const set = listeners.get(topic) ?? new Set();
			set.add(fn);
			listeners.set(topic, set);
			return () => {
				set.delete(fn);
			};
		},
		emit(topic: string, payload: unknown) {
			for (const fn of listeners.get(topic) ?? []) fn(payload);
		},
	};
}

const flushAsync = () => new Promise<void>((resolve) => setTimeout(resolve, 40));

const rejectAfter = (message: string, delayMs: number) =>
	new Promise<never>((_, reject) => {
		setTimeout(() => reject(new Error(message)), delayMs);
	});

async function runVaultScenario(
	cwd: string,
	listeners: ((req: ReadRequest) => void)[],
	options: { needVault: boolean; setHasVault?: (value: boolean) => void },
): Promise<unknown[]> {
	const bus = createEventBus();
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", onUnhandled);
	try {
		for (const listener of listeners) {
			bus.on("pi-knowledge:read", (raw) => listener(raw as ReadRequest));
		}
		const pi = { events: bus } as unknown as ExtensionAPI;
		const ctx = { cwd, isProjectTrusted: () => true } as unknown as ExtensionContext;
		const detach = listenVault(pi, ctx);
		const pending: Promise<unknown>[] = [];
		bus.emit("pi-knowledge:recall-candidates/v1", {
			v: 1,
			query: "check recall",
			projectTrusted: true,
			needVault: options.needVault,
			add: vi.fn(),
			...(options.setHasVault ? { setHasVault: options.setHasVault } : {}),
			waitUntil: (work: Promise<unknown>) => {
				pending.push(work);
			},
		});
		await Promise.all(pending);
		await flushAsync();
		detach();
		return unhandled;
	} finally {
		process.off("unhandledRejection", onUnhandled);
	}
}

describe("listenVault multi-listener pi-knowledge:read safety", () => {
	const dirs: string[] = [];
	const makeTempDir = () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-fastbrain-vault-hook-"));
		dirs.push(dir);
		return dir;
	};

	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("avoids unhandledRejection when 1st listener rejects asynchronously and 2nd resolves", async () => {
		const cwd = makeTempDir();
		const unhandled = await runVaultScenario(
			cwd,
			[
				(req) => req.reply(rejectAfter("stale lock lease", 10)),
				(req) => req.reply(Promise.resolve({ v: 1, result: { bound: true, vaultRoot: cwd } })),
			],
			{ needVault: true },
		);
		expect(unhandled).toEqual([]);
	});

	it("avoids unhandledRejection when both listeners reject asynchronously", async () => {
		const cwd = makeTempDir();
		const unhandled = await runVaultScenario(
			cwd,
			[
				(req) => req.reply(rejectAfter("first listener failed", 5)),
				(req) => req.reply(rejectAfter("second listener failed", 15)),
			],
			{ needVault: true },
		);
		expect(unhandled).toEqual([]);
	});

	it("keeps first reply and swallows orphan rejection from second listener", async () => {
		const cwd = makeTempDir();
		const setHasVault = vi.fn();
		const unhandled = await runVaultScenario(
			cwd,
			[
				(req) =>
					req.reply(
						Promise.resolve({
							v: 1,
							result: req.query === "binding" ? { bound: true, vaultRoot: cwd } : { items: [] },
						}),
					),
				(req) => req.reply(rejectAfter("orphan listener error", 10)),
			],
			{ needVault: false, setHasVault },
		);
		expect(setHasVault).toHaveBeenCalledWith(true);
		expect(unhandled).toEqual([]);
	});
});
