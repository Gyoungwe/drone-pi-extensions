import { describe, expect, it } from "vitest";
import type { CalibrationReport } from "../src/decisions/calibration.js";
import { compareCalibrationReports as compareFromIndex } from "../src/index.js";
import { compareCalibrationReports } from "../src/service.js";

function makeReport(total: number, failed: number[]): CalibrationReport {
	const correct = Math.max(0, total - failed.length);
	return {
		total,
		correct,
		accuracy: total > 0 ? correct / total : 0,
		minAccuracy: 0.9,
		passed: total > 0 && correct / total >= 0.9,
		failed,
	};
}

describe("compareCalibrationReports (I587-C)", () => {
	it("is cleanly re-exported from package entrypoints", () => {
		expect(compareCalibrationReports).toBe(compareFromIndex);
	});

	it("passes zero-regression gate when regressions === 0 and fixes >= 1", () => {
		const baseline = makeReport(10, [2, 5]);
		const candidate = makeReport(10, [5]);
		const cmp = compareCalibrationReports(baseline, candidate);
		expect(cmp).toEqual({
			baselineTotal: 10,
			candidateTotal: 10,
			comparedTotal: 10,
			regressions: [],
			fixes: [2],
			unchangedPassCount: 8,
			unchangedFailCount: 1,
			passedZeroRegressionGate: true,
		});
	});

	it("fails zero-regression gate on even a 1-case regression despite net fixes", () => {
		const baseline = makeReport(10, [1, 2, 5]);
		const candidate = makeReport(10, [3, 5]);
		const cmp = compareCalibrationReports(baseline, candidate);
		expect(cmp.regressions).toEqual([3]);
		expect(cmp.fixes).toEqual([1, 2]);
		expect(cmp.unchangedPassCount).toBe(6);
		expect(cmp.unchangedFailCount).toBe(1);
		expect(cmp.passedZeroRegressionGate).toBe(false);
	});

	it("fails zero-regression gate when there are 0 regressions and 0 fixes", () => {
		const baseline = makeReport(5, [2]);
		const candidate = makeReport(5, [2]);
		const cmp = compareCalibrationReports(baseline, candidate);
		expect(cmp.regressions).toEqual([]);
		expect(cmp.fixes).toEqual([]);
		expect(cmp.passedZeroRegressionGate).toBe(false);
	});

	it("handles empty sets safely (fail-closed)", () => {
		const empty = makeReport(0, []);
		expect(compareCalibrationReports(empty, empty)).toEqual({
			baselineTotal: 0,
			candidateTotal: 0,
			comparedTotal: 0,
			regressions: [],
			fixes: [],
			unchangedPassCount: 0,
			unchangedFailCount: 0,
			passedZeroRegressionGate: false,
		});
		expect(compareCalibrationReports(makeReport(4, [0]), empty).passedZeroRegressionGate).toBe(false);
	});

	it("handles mismatched sets safely (shrinking fails closed, expanding with 0 baseline regressions passes)", () => {
		const shrunk = compareCalibrationReports(makeReport(5, [1]), makeReport(3, []));
		expect(shrunk.fixes).toEqual([1]);
		expect(shrunk.regressions).toEqual([3, 4]);
		expect(shrunk.passedZeroRegressionGate).toBe(false);

		const expanded = compareCalibrationReports(makeReport(5, [1]), makeReport(7, [6]));
		expect(expanded.fixes).toEqual([1]);
		expect(expanded.regressions).toEqual([]);
		expect(expanded.unchangedPassCount).toBe(4);
		expect(expanded.passedZeroRegressionGate).toBe(true);
	});
});

describe("compareCalibrationReports edge cases (I587-C review)", () => {
	it("handles unsorted failed indices deterministically", () => {
		const unsorted = compareCalibrationReports(makeReport(5, [4, 1]), makeReport(5, [4]));
		expect(unsorted.fixes).toEqual([1]);
		expect(unsorted.regressions).toEqual([]);
		expect(unsorted.unchangedPassCount).toBe(3);
		expect(unsorted.unchangedFailCount).toBe(1);
		expect(unsorted.passedZeroRegressionGate).toBe(true);
	});

	it("fails closed on malformed, out-of-range, duplicate, or inconsistent reports", () => {
		const validBase = makeReport(5, [1]);
		expect(
			compareCalibrationReports(validBase, { ...makeReport(5, []), failed: [Number.NaN] })
				.passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, { ...makeReport(5, []), failed: [99] }).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, { ...makeReport(5, []), failed: [-1] }).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 4,
				accuracy: 0.8,
				minAccuracy: 0.9,
				passed: false,
				failed: [1, 1],
			}).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 0,
				accuracy: 0,
				minAccuracy: 0.9,
				passed: false,
				failed: [],
			}).passedZeroRegressionGate,
		).toBe(false);
		expect(compareCalibrationReports(null as never, validBase).passedZeroRegressionGate).toBe(false);
		expect(
			compareCalibrationReports(validBase, { ...makeReport(5, []), failed: null as never })
				.passedZeroRegressionGate,
		).toBe(false);
	});
});

describe("compareCalibrationReports adversarial hardening (Carbon R1)", () => {
	it("handles huge shrinking baseline in O(|baseFailed|+|candFailed|) without RangeError/DoS (Carbon R1 #1)", () => {
		const hugeBase: CalibrationReport = {
			total: 1_000_000_000,
			correct: 999_999_997,
			accuracy: 999_999_997 / 1_000_000_000,
			minAccuracy: 0.9,
			passed: true,
			failed: [0, 1, 2],
		};
		const tinyCand = makeReport(10, []);
		const cmp = compareCalibrationReports(hugeBase, tinyCand);
		expect(cmp.passedZeroRegressionGate).toBe(false);
		expect(cmp.baselineTotal).toBe(1_000_000_000);
		expect(cmp.candidateTotal).toBe(10);
		expect(cmp.comparedTotal).toBe(10);
		expect(cmp.fixes).toEqual([0, 1, 2]);
		expect(cmp.regressions.length).toBe(1024);
		expect(cmp.regressions[0]).toBe(10);
	});
});

it("compareCalibrationReports fails closed when passed boolean contradicts accuracy vs minAccuracy (Carbon R2 #5)", () => {
	const contradictoryBase: CalibrationReport = {
		total: 5,
		correct: 0,
		accuracy: 0,
		minAccuracy: 0.9,
		passed: true,
		failed: [0, 1, 2, 3, 4],
	};
	expect(compareCalibrationReports(contradictoryBase, makeReport(5, [])).passedZeroRegressionGate).toBe(
		false,
	);
	const shrunk2000 = compareCalibrationReports(makeReport(2010, [0]), makeReport(10, []));
	expect(shrunk2000.passedZeroRegressionGate).toBe(false);
	expect(shrunk2000.regressions.length).toBe(1024);
	expect(shrunk2000.regressions[0]).toBe(10);
});

describe("compareCalibrationReports numeric integrity (Carbon R1 #7)", () => {
	it("fails closed when accuracy, minAccuracy, or passed are NaN/Infinity/invalid (Carbon R1 #7)", () => {
		const validBase = makeReport(5, [1]);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 5,
				accuracy: Number.NaN,
				minAccuracy: 0.9,
				passed: true,
				failed: [],
			}).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 5,
				accuracy: 1,
				minAccuracy: Number.POSITIVE_INFINITY,
				passed: true,
				failed: [],
			}).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 5,
				accuracy: 1,
				minAccuracy: 0.9,
				passed: "yes" as never,
				failed: [],
			}).passedZeroRegressionGate,
		).toBe(false);
		expect(
			compareCalibrationReports(validBase, {
				total: 5,
				correct: 5,
				accuracy: 0.2,
				minAccuracy: 0.9,
				passed: true,
				failed: [],
			}).passedZeroRegressionGate,
		).toBe(false);
	});
});
