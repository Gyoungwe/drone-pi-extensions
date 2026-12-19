import { expect, it } from "vitest";
import { isProcessGroupAlive, parseLinuxProcStat } from "../src/tasks/runner-process.js";

it("returns false for an invalid process group", () => {
	expect(isProcessGroupAlive(-1)).toBe(false);
});

it("parses names containing spaces and right parentheses and classifies states", () => {
	expect(parseLinuxProcStat("12 (a b) c) Z 1 34 ...")).toEqual({ state: "Z", pgid: 34 });
	expect(parseLinuxProcStat("12 (a b) c) R 1 34 ...")?.state).toBe("R");
	expect(parseLinuxProcStat("12 (a b) c) X 1 34 ...")?.state).toBe("X");
});
