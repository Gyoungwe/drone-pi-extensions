import type { DatabaseSync } from "node:sqlite";
import type { FactProjectionStore, InquiryStorage } from "./storage-contract.js";

/** Internal engine port shared by the canonical Node SQLite adapters. */
export type InquirySqliteValue = string | number | null;
export interface InquirySqliteStatement {
	get(...parameters: InquirySqliteValue[]): unknown;
	all(...parameters: InquirySqliteValue[]): readonly unknown[];
	run(...parameters: InquirySqliteValue[]): void;
}
export interface InquirySqliteConnection {
	exec(sql: string): void;
	prepare(sql: string): InquirySqliteStatement;
	serialize(operation: () => Promise<void>): Promise<void>;
	close(): void;
}
export interface InquirySqliteSource {
	readonly bytes?: Uint8Array;
	readonly filePath?: string;
}
export interface InquirySqliteManagedStorage extends InquiryStorage {
	exportBytes(): Promise<Uint8Array>;
	factProjection(): FactProjectionStore;
	close(): Promise<void>;
}
export interface InquirySqliteEngine {
	open(projectId: string, source?: Uint8Array | InquirySqliteSource): InquirySqliteManagedStorage;
	inspect(source: Uint8Array | InquirySqliteSource): {
		projectId: string;
		schemaVersion: number;
		revision: number;
	};
}
export function createNodeSqliteConnection(database: DatabaseSync): InquirySqliteConnection {
	let pending = Promise.resolve();
	return {
		exec: (sql) => database.exec(sql),
		prepare: (sql) => database.prepare(sql),
		serialize(operation) {
			const next = pending.then(operation);
			pending = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		},
		close: () => database.close(),
	};
}
