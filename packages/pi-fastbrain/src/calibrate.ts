/** Explicit manual calibration using the configured extension mode. */
import { readFileSync } from "node:fs";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseCalibrationFile, runCalibration } from "./decisions/calibration.js";
import { openService } from "./service.js";

const [fixture, minimum = "0.9"] = process.argv.slice(2);
if (!fixture) throw Error("Provide a calibration fixture");
const service = openService(getAgentDir);
try {
	const report = await runCalibration(
		service.decisionModel,
		parseCalibrationFile(readFileSync(fixture, "utf8")),
		Number(minimum),
	);
	console.log(JSON.stringify(report, null, 2));
	process.exitCode = report.passed ? 0 : 1;
} finally {
	await service.localLaya.dispose();
}
