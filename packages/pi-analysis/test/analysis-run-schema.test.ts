import { describe, expect, it } from "vitest";
import { analysisRunParameters } from "../src/extension.js";

describe("analysis_run explicit TypeBox schema", () => {
	it("exposes explicit properties for spec, evidence, inputs, and contrast while preserving additionalProperties", () => {
		const schema = analysisRunParameters as Record<string, unknown>;
		expect(schema.type).toBe("object");
		expect(schema.additionalProperties).toBe(true);

		const props = schema.properties as Record<string, Record<string, unknown>>;
		expect(props.spec?.type).toBe("object");
		expect(props.spec?.additionalProperties).toBe(true);
		expect(Object.keys((props.spec?.properties as Record<string, unknown>) ?? {})).toEqual(
			expect.arrayContaining([
				"workflow",
				"profile",
				"samplesheet",
				"genome",
				"outdir",
				"outputs",
				"dataDesign",
				"options",
			]),
		);
		const workflowSchema = (props.spec?.properties as Record<string, Record<string, unknown>>)?.workflow;
		expect(Array.isArray(workflowSchema?.anyOf)).toBe(true);
		const workflowTypes = ((workflowSchema?.anyOf as Array<{ type?: string }> | undefined) ?? []).map(
			(branch) => branch.type,
		);
		expect(workflowTypes).toEqual(expect.arrayContaining(["string", "object"]));

		expect(props.evidence?.type).toBe("object");
		expect(props.evidence?.additionalProperties).toBe(true);
		expect(Object.keys((props.evidence?.properties as Record<string, unknown>) ?? {})).toEqual(
			expect.arrayContaining([
				"method",
				"groupColumn",
				"biologicalUnitColumn",
				"contrastResolved",
				"referenceResolved",
				"scientificPlan",
			]),
		);

		expect(Object.keys((props.inputs?.properties as Record<string, unknown>) ?? {})).toEqual(
			expect.arrayContaining(["countMatrix", "sampleDesign"]),
		);
		expect(Object.keys((props.contrast?.properties as Record<string, unknown>) ?? {})).toEqual(
			expect.arrayContaining(["conditionColumn", "numerator", "denominator"]),
		);
	});
});
