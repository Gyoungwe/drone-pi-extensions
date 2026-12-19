import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { openPlanDb } from "../src/swarm/plan-db.js";

it("migrates a legacy plans table idempotently", () => {
	const dir = mkdtempSync(join(tmpdir(), "i548-"));
	const db = new DatabaseSync(join(dir, "plans.sqlite"));
	db.exec(
		"CREATE TABLE plans (plan_id TEXT PRIMARY KEY, swarm_id TEXT NOT NULL, title TEXT NOT NULL, plan_hash TEXT NOT NULL, status TEXT NOT NULL, root_budget_limit REAL NOT NULL, root_budget_used REAL NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
	);
	db.close();
	const first = openPlanDb({ dataDir: dir, backend: "sqlite" });
	first.close();
	const second = openPlanDb({ dataDir: dir, backend: "sqlite" });
	const columns = new DatabaseSync(join(dir, "plans.sqlite")).prepare("PRAGMA table_info(plans)").all() as {
		name: string;
	}[];
	second.close();
	rmSync(dir, { recursive: true, force: true });
	expect(columns.filter((c) => c.name === "project_dir")).toHaveLength(1);
});
