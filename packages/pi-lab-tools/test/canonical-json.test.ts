import { describe, expect, it } from "vitest";
import { createPipelineWorkflowSpec, hashWorkflowSpec } from "../src/compute/catalog.js";

describe("pi-lab-tools canonicalJson", () => {
	it("omits undefined object properties instead of emitting illegal undefined tokens", () => {
		const base = createPipelineWorkflowSpec("rnaseq", {
			samplesheet: "samples.csv",
			genome: "GRCh38",
		});
		const withUndefined = {
			...base,
			metadata: {
				...base.metadata,
				optionalNote: undefined as unknown as string,
			},
		};
		expect(hashWorkflowSpec(withUndefined)).toBe(hashWorkflowSpec(base));
	});
});
