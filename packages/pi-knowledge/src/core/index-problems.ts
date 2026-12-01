import type { DatabaseSync } from "node:sqlite";
import { type CountRow, rowsOf } from "./index-runtime-schema.js";

interface ProblemRow {
	path: string;
	message: string;
}

/** Every recorded read failure; `status` still shows only the first 20, this pages through all of them. */
export function problemsPage(db: DatabaseSync, args: { offset?: number; limit?: number }) {
	const offset = Math.max(0, Math.floor(args.offset ?? 0));
	const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 50)));
	return {
		total: Number(rowsOf<CountRow>(db.prepare("SELECT count(*) count FROM problems")).one().count),
		offset,
		limit,
		items: rowsOf<ProblemRow>(
			db.prepare("SELECT path,message FROM problems ORDER BY path LIMIT ? OFFSET ?"),
		).all(limit, offset),
	};
}

/** The recorded read failure of each path, for the health check. */
export function problemMap(db: DatabaseSync): Map<string, string> {
	const rows = rowsOf<ProblemRow>(db.prepare("SELECT path,message FROM problems")).all();
	return new Map(rows.map(({ path, message }) => [path, message]));
}
