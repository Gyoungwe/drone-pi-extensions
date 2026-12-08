import { describe, expect, it } from "vitest";
import type { InquirySqliteConnection } from "../src/sqlite-connection.js";
import { configureInquirySqlite } from "../src/sqlite-storage.js";

describe("configureInquirySqlite WAL pragmas", () => {
	it("configures WAL mode with PRAGMA synchronous = NORMAL instead of FULL", () => {
		const statements: string[] = [];
		const fakeDb: InquirySqliteConnection = {
			exec(sql: string) {
				statements.push(sql);
			},
			prepare() {
				throw new Error("unexpected prepare");
			},
			close() {
				return undefined;
			},
			serialize(fn) {
				return fn();
			},
		};

		configureInquirySqlite(fakeDb);

		expect(statements).toContain("PRAGMA journal_mode = WAL");
		expect(statements).toContain("PRAGMA synchronous = NORMAL");
		expect(statements).not.toContain("PRAGMA synchronous = FULL");
	});
});
