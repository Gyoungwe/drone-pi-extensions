import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planWorkspacePromotion, workspaceLayout } from "../src/workspace.js";
import { artifact } from "./helpers/inquiry-fixtures.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("pi-inquiry workspace symlink escape protection", () => {
	it("rejects artifact paths traversing a symlink outside project root", () => {
		const root = mkdtempSync(join(tmpdir(), "pi-inquiry-sym-root-"));
		const outside = mkdtempSync(join(tmpdir(), "pi-inquiry-sym-out-"));
		tempDirs.push(root, outside);
		mkdirSync(join(root, "runs", "task-1"), { recursive: true });
		symlinkSync(outside, join(root, "runs", "task-1", "run-1"));

		const layout = workspaceLayout(root);
		expect(() =>
			planWorkspacePromotion({
				layout,
				run: {
					id: "run-1",
					taskId: "task-1",
					root: join(root, "runs", "task-1", "run-1"),
					state: "frozen",
					createdAt: "2026-01-01T00:00:00Z",
				},
				artifacts: [artifact({ path: "runs/task-1/run-1/secret.txt" })],
			}),
		).toThrow(/symlink|escape/i);
	});
});
