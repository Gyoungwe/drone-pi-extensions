import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { createNodeSqliteConnection, type InquirySqliteEngine } from "./sqlite-connection.js";
import {
	CanonicalSqliteInquiryStorage,
	readInquirySqliteMetadata,
	toManagedSqliteStorage,
} from "./sqlite-storage.js";

function materializeTempDb(bytes: Uint8Array): { dir: string; filePath: string } {
	const dir = mkdtempSync(join(tmpdir(), "pi-inquiry-sqlite-"));
	const filePath = join(dir, "ledger.sqlite");
	try {
		writeFileSync(filePath, bytes, { mode: 0o600 });
	} catch (error) {
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	return { dir, filePath };
}

async function exportDatabaseBytes(database: DatabaseSync): Promise<Uint8Array> {
	const dir = mkdtempSync(join(tmpdir(), "pi-inquiry-export-"));
	const outFile = join(dir, "ledger.sqlite");
	try {
		await backup(database, outFile);
		const exported = new DatabaseSync(outFile);
		try {
			exported.exec("PRAGMA journal_mode = DELETE");
		} finally {
			exported.close();
		}
		return new Uint8Array(readFileSync(outFile));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Native Node 22+ `node:sqlite` engine for Inquiry byte-level CAS and staging. */
export function createInquirySqliteEngine(): InquirySqliteEngine {
	return {
		inspect(source) {
			const bytes = source instanceof Uint8Array ? source : source.bytes;
			if (!bytes) throw new Error("Inquiry SQLite inspect requires bytes");
			const temp = materializeTempDb(bytes);
			try {
				const database = new DatabaseSync(`${pathToFileURL(temp.filePath).href}?immutable=1`, {
					readOnly: true,
				});
				const connection = createNodeSqliteConnection(database);
				try {
					const meta = readInquirySqliteMetadata(connection);
					return { projectId: meta.project_id, schemaVersion: meta.schema_version, revision: meta.revision };
				} finally {
					connection.close();
				}
			} finally {
				rmSync(temp.dir, { recursive: true, force: true });
			}
		},
		open(projectId, source) {
			if (!projectId.trim()) throw new Error("Inquiry projectId cannot be empty");
			const bytes = source instanceof Uint8Array ? source : source?.bytes;
			if (source !== undefined && !bytes) throw new Error("Inquiry SQLite open requires bytes");
			const temp = bytes ? materializeTempDb(bytes) : undefined;
			const cleanup = () => temp && rmSync(temp.dir, { recursive: true, force: true });
			try {
				const database = new DatabaseSync(temp ? temp.filePath : ":memory:");
				const connection = createNodeSqliteConnection(database);
				const storage = new CanonicalSqliteInquiryStorage(projectId, connection);
				return toManagedSqliteStorage(storage, connection, () => exportDatabaseBytes(database), cleanup);
			} catch (error) {
				cleanup();
				throw error;
			}
		},
	};
}
