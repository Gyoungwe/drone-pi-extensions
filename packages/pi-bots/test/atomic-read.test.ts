import { expect, test } from "vitest";
import { readJsonSafe } from "../src/store/atomic.js";

test("only a missing file is optional", () => {
	expect(readJsonSafe(`${import.meta.filename}.missing`)).toBeUndefined();
	expect(() => readJsonSafe(`${import.meta.filename}/child`)).toThrow(/ENOTDIR/);
	expect(() => readJsonSafe(import.meta.filename)).toThrow(SyntaxError);
});
