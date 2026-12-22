import type { DatabaseSync } from "node:sqlite";

export interface JsonlBudgetSharesPart {
	budgetShares?: Record<string, number>;
}

export interface BudgetShareTxOps {
	getRootBudgetShare(planId: string, rootRunId: string): number;
	setRootBudgetShare(planId: string, rootRunId: string, usedTokens: number): void;
}

export const BUDGET_SHARE_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS plan_root_budget_shares (
	plan_id TEXT NOT NULL, root_run_id TEXT NOT NULL, used_tokens REAL NOT NULL,
	PRIMARY KEY (plan_id, root_run_id), FOREIGN KEY (plan_id) REFERENCES plans(plan_id) ON DELETE CASCADE
);`;

const UPSERT_SHARE_SQL = `INSERT INTO plan_root_budget_shares (plan_id, root_run_id, used_tokens)
VALUES (?, ?, ?) ON CONFLICT(plan_id, root_run_id) DO UPDATE SET used_tokens=excluded.used_tokens`;

const shareKey = (planId: string, rootRunId: string): string => `${planId}\u0000${rootRunId}`;

function safeShareValue(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

export function createSqliteBudgetShareOps(db: DatabaseSync): BudgetShareTxOps {
	return {
		getRootBudgetShare(planId, rootRunId) {
			const row = db
				.prepare("SELECT used_tokens FROM plan_root_budget_shares WHERE plan_id = ? AND root_run_id = ?")
				.get(planId, rootRunId) as { used_tokens?: number } | undefined;
			return safeShareValue(row?.used_tokens);
		},
		setRootBudgetShare(planId, rootRunId, usedTokens) {
			const safe = safeShareValue(usedTokens);
			if (safe === 0) {
				db.prepare("DELETE FROM plan_root_budget_shares WHERE plan_id = ? AND root_run_id = ?").run(
					planId,
					rootRunId,
				);
				return;
			}
			db.prepare(UPSERT_SHARE_SQL).run(planId, rootRunId, safe);
		},
	};
}

export function createJsonlBudgetShareOps(
	snapshot: JsonlBudgetSharesPart,
	markDirty: () => void,
): BudgetShareTxOps {
	return {
		getRootBudgetShare(planId, rootRunId) {
			return safeShareValue(snapshot.budgetShares?.[shareKey(planId, rootRunId)]);
		},
		setRootBudgetShare(planId, rootRunId, usedTokens) {
			const safe = safeShareValue(usedTokens);
			if (!snapshot.budgetShares) snapshot.budgetShares = {};
			const key = shareKey(planId, rootRunId);
			if (safe === 0) {
				if (key in snapshot.budgetShares) {
					delete snapshot.budgetShares[key];
					markDirty();
				}
				return;
			}
			snapshot.budgetShares[key] = safe;
			markDirty();
		},
	};
}
