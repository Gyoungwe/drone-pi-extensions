import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildDoctorReport, PI_CORE_PACKAGE_VERSION } from "../src/commands.js";

describe("pi-core package version sync", () => {
	it("reports the same version as packages/pi-core/package.json in doctor reports", () => {
		const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
			version: string;
		};
		expect(PI_CORE_PACKAGE_VERSION).toBe(pkg.version);
		const report = buildDoctorReport(
			{
				getAllTools: () => [{ name: "ask_user" }, { name: "todo" }, { name: "memory_save" }] as never,
				getCommands: () => [{ name: "pi-core-doctor" }, { name: "pi-core-example" }] as never,
			},
			"1.8.0",
		);
		expect(report.plugin.version).toBe(pkg.version);
	});
});
