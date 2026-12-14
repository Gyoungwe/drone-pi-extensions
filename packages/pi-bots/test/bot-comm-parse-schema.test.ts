import { describe, expect, it } from "vitest";
import { validateEvidence, validateFindings } from "../src/tools/bot-comm-parse.js";

describe("bot-comm-parse alignment with handoff-schema", () => {
	it("rejects non-integer, zero, negative, or inverted line ranges in evidence pointers", () => {
		const res = validateEvidence([
			{ path: "src/a.ts", lineStart: 0 },
			{ path: "src/b.ts", lineStart: 1.5 },
			{ path: "src/c.ts", lineStart: 10, lineEnd: 5 },
			{ path: "src/d.ts", quote: 123 },
			{ path: "src/ok.ts", lineStart: 2, lineEnd: 4, quote: "ok", note: "valid" },
		]);
		expect(res.evidence).toEqual([
			{ path: "src/ok.ts", lineStart: 2, lineEnd: 4, quote: "ok", note: "valid" },
		]);
		expect(res.issues).toHaveLength(4);
	});

	it("enforces handoffFindingSchema severity enum values", () => {
		const res = validateFindings(
			[
				{ message: "Valid finding", severity: "major", evidence: [{ path: "src/a.ts", lineStart: 1 }] },
				{ message: "Bad severity", severity: "urgent", evidence: [{ path: "src/b.ts", lineStart: 1 }] },
			],
			true,
		);
		expect(res.findings).toHaveLength(1);
		expect(res.findings[0]?.severity).toBe("major");
		expect(res.issues).toHaveLength(1);
		expect(res.issues[0]?.message).toContain('invalid "severity"');
	});
});
