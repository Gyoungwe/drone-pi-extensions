import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { canonicalizePathSync, canonicalWorkspaceId } from "@gyoungwe/node-runtime/path-safety";
import { getPiBotsPaths } from "../paths.js";
import type { RootRunCounters } from "../runtime/state.js";
import { openPlanDb } from "./plan-db.js";

function hasPlanLedgerFile(agentDir: string): boolean {
	const { dataDir } = getPiBotsPaths(agentDir);
	return existsSync(join(dataDir, "plans.sqlite")) || existsSync(join(dataDir, "plans-ledger.json"));
}

function findActivePlanIdForCwd(agentDir: string, cwd: string): string | undefined {
	if (!hasPlanLedgerFile(agentDir)) return undefined;
	const targetWorkspace = canonicalWorkspaceId(canonicalizePathSync(cwd));
	const db = openPlanDb({ agentDir });
	try {
		const matches = db
			.listPlans()
			.filter(
				(plan) =>
					plan.status === "active" &&
					Boolean(plan.projectDir) &&
					canonicalWorkspaceId(plan.projectDir as string) === targetWorkspace,
			)
			.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
		return matches[0]?.planId;
	} finally {
		db.close();
	}
}

export function syncPlanBudgetUsed(options: {
	agentDir: string;
	cwd: string;
	planId?: string;
	usedTokens: number;
	counters: RootRunCounters;
}): void {
	const { agentDir, cwd, usedTokens, counters } = options;
	if (!hasPlanLedgerFile(agentDir)) return;
	try {
		const targetPlanId = options.planId ?? counters.planId ?? findActivePlanIdForCwd(agentDir, cwd);
		if (!targetPlanId) return;
		const db = openPlanDb({ agentDir });
		try {
			db.transaction((tx) => {
				const plan = tx.getPlan(targetPlanId);
				if (!plan) return;
				counters.planId = plan.planId;
				if (plan.rootBudgetUsed === usedTokens) return;
				tx.putPlan({ ...plan, rootBudgetUsed: usedTokens, updatedAt: new Date().toISOString() });
			});
		} finally {
			db.close();
		}
	} catch (error) {
		console.warn(`[pi-bots] Failed to sync root_budget_used: ${errorMessage(error)}`);
	}
}
