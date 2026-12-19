import { expect, it } from "vitest";
import { parseSwarmCommandArgs } from "../src/commands/swarm.js";

it("supports explicit cross-project status and keeps legacy plans representable", () => {
	expect(parseSwarmCommandArgs("status --all")).toEqual({ kind: "status", allProjects: true });
	expect(parseSwarmCommandArgs("status legacy-plan")).toEqual({ kind: "status", planId: "legacy-plan" });
});
