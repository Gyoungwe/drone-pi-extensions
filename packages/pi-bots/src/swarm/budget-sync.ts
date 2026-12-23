import { existsSync } from "node:fs";
import { join } from "node:path";
import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { getPiBotsPaths } from "../paths.js";
import type { RootRunCounters } from "../runtime/state.js";
import { openPlanDb } from "./plan-db.js";

function hasPlanLedgerFile(agentDir: string): boolean {
	const { dataDir } = getPiBotsPaths(agentDir);
	return existsSync(join(dataDir, "plans.sqlite")) || existsSync(join(dataDir, "plans-ledger.json"));
}

export function syncPlanBudgetUsed(options: {
	agentDir: string;
	cwd: string;
	planId?: string;
	rootRunId?: string;
	usedTokens: number;
	reset?: boolean;
	counters: RootRunCounters;
}): void {
	const { agentDir, usedTokens, counters } = options;
	const rootRunId = options.rootRunId ?? counters.rootRunId ?? "__default_root__";
	if (!hasPlanLedgerFile(agentDir)) return;
	if (!Number.isFinite(usedTokens) || usedTokens < 0) return;
	// Never fall back by cwd: only attribute token usage when an explicit planId is bound.
	const targetPlanId = options.planId?.trim() || counters.planId?.trim();
	if (!targetPlanId) return;
	try {
		const db = openPlanDb({ agentDir });
		try {
			db.transaction((tx) => {
				const plan = tx.getPlan(targetPlanId);
				if (!plan) return;
				counters.planId = plan.planId;
				const prevShare = tx.getRootBudgetShare(plan.planId, rootRunId);
				if (options.reset === true) {
					if (prevShare === 0) return;
					tx.setRootBudgetShare(plan.planId, rootRunId, 0);
					tx.putPlan({
						...plan,
						rootBudgetUsed: Math.max(0, plan.rootBudgetUsed - prevShare),
						updatedAt: new Date().toISOString(),
					});
					return;
				}
				const delta = usedTokens - prevShare;
				if (delta <= 0) return;
				tx.setRootBudgetShare(plan.planId, rootRunId, usedTokens);
				tx.putPlan({
					...plan,
					rootBudgetUsed: plan.rootBudgetUsed + delta,
					updatedAt: new Date().toISOString(),
				});
			});
		} finally {
			db.close();
		}
	} catch (error) {
		console.warn(`[pi-bots] Failed to sync root_budget_used: ${errorMessage(error)}`);
	}
}

export function extendPlanBudgetLimit(options: {
	agentDir: string;
	planId: string;
	deltaTokens: number;
}): boolean {
	const { agentDir, planId, deltaTokens } = options;
	if (!hasPlanLedgerFile(agentDir) || !planId.trim() || !Number.isFinite(deltaTokens) || deltaTokens <= 0) {
		return false;
	}
	try {
		const db = openPlanDb({ agentDir });
		try {
			return db.transaction((tx) => {
				const plan = tx.getPlan(planId);
				if (!plan || plan.rootBudgetLimit === 0) return false;
				tx.putPlan({
					...plan,
					rootBudgetLimit: plan.rootBudgetLimit + deltaTokens,
					updatedAt: new Date().toISOString(),
				});
				return true;
			});
		} finally {
			db.close();
		}
	} catch (error) {
		console.warn(`[pi-bots] Failed to extend plan root_budget_limit: ${errorMessage(error)}`);
		return false;
	}
}
