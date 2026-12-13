import { expect, test } from "vitest";
import { truncateUtf8Bytes } from "../src/stateful-repl-protocol.js";

test("preserves literal replacement characters and drops only incomplete codepoints", () => {
	expect(truncateUtf8Bytes("�a", 3)).toBe("�");
	expect(truncateUtf8Bytes("中😀", 6)).toBe("中");
	expect(truncateUtf8Bytes("中😀!", 7)).toBe("中😀");
});
