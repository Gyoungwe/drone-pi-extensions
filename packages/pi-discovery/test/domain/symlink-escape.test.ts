import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DiscoveryService } from "../../src/service.js";

const mockJournal = () => ({
	read: async () => [],
	write: async () => undefined,
	append: async () => undefined,
	readAll: async () => [],
	replaceAll: async () => undefined,
});

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-discovery symlink escape protection", () => {
	it("rejects runDirectory traversing a symlink outside project root", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-disc-sym-root-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-disc-sym-out-"));
		tempDirs.push(root, outside);
		mkdirSync(join(root, "runs"), { recursive: true });
		symlinkSync(outside, join(root, "runs", "escape"));

		const service = new DiscoveryService({
			projectId: "proj-1",
			projectRoot: root,
			services: { journal: mockJournal } as never,
			kernelRunner: {
				capabilities: () => ({
					kind: "fake",
					languages: ["python"],
					networkDisabled: true,
					writesOnlyToRunDirectory: true,
				}),
				createSession: async () => {
					throw new Error("should not create session");
				},
			},
		});

		await expect(
			service.createKernelSession({
				sessionId: "sess-1",
				language: "python",
				runDirectory: "runs/escape/sub",
			}),
		).rejects.toThrow(/symlink|escape|runs/i);
	});

	it("rejects runDirectory when project runs/ itself is a symlink outside project root", async () => {
		const root = mkdtempSync(join(tmpdir(), "pi-disc-runs-sym-root-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-disc-runs-sym-out-"));
		tempDirs.push(root, outside);
		symlinkSync(outside, join(root, "runs"));

		const service = new DiscoveryService({
			projectId: "proj-2",
			projectRoot: root,
			services: { journal: mockJournal } as never,
			kernelRunner: {
				capabilities: () => ({
					kind: "fake",
					languages: ["python"],
					networkDisabled: true,
					writesOnlyToRunDirectory: true,
				}),
				createSession: async () => {
					throw new Error("should not create session");
				},
			},
		});

		await expect(
			service.createKernelSession({
				sessionId: "sess-2",
				language: "python",
				runDirectory: "runs/r1",
			}),
		).rejects.toThrow(/symlink|escape|runs/i);
	});
});
