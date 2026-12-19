import { expect, it } from "vitest";
import { isProcessGroupAlive } from "../src/tasks/runner-process.js";

it("returns false for an invalid process group", () => {
	expect(isProcessGroupAlive(-1)).toBe(false);
});
