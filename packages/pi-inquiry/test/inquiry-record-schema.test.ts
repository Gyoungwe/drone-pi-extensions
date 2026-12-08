import { describe, expect, it } from "vitest";
import { inquiryRecordParameters } from "../src/tools.js";

describe("inquiry_record explicit TypeBox schema", () => {
	it("exposes explicit record properties and preserves additionalProperties for all 5 ledger kinds", () => {
		const schema = inquiryRecordParameters as Record<string, unknown>;
		expect(schema.type).toBe("object");
		expect(schema.additionalProperties).toBe(true);

		const props = schema.properties as Record<string, Record<string, unknown>>;
		expect(props.kind).toBeDefined();
		expect(props.record?.type).toBe("object");
		expect(props.record?.additionalProperties).toBe(true);

		const recordProps = Object.keys((props.record?.properties as Record<string, unknown>) ?? {});
		expect(recordProps).toEqual(
			expect.arrayContaining([
				"id",
				"projectId",
				"statement",
				"summary",
				"kind",
				"path",
				"sha256",
				"artifactIds",
				"hypothesisIds",
				"outcome",
				"basis",
			]),
		);
	});
});
