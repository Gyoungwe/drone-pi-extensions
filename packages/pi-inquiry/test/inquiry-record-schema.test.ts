import { describe, expect, it } from "vitest";
import { inquiryRecordParameters } from "../src/tools.js";

describe("inquiry_record explicit TypeBox schema", () => {
	it("exposes explicit record properties and preserves additionalProperties for all 5 ledger kinds", () => {
		expect(inquiryRecordParameters).toMatchObject({ type: "object", additionalProperties: true });

		const { kind, record } = inquiryRecordParameters.properties;
		expect(kind).toBeDefined();
		expect(record).toMatchObject({ type: "object", additionalProperties: true });

		const recordProps = Object.keys(record.properties);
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
