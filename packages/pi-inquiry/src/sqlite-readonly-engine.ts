import { lstatSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
	createNodeSqliteConnection,
	type InquirySqliteEngine,
	type InquirySqliteSource,
} from "./sqlite-connection.js";
import {
	CanonicalSqliteInquiryStorage,
	readInquirySqliteMetadata,
	toManagedSqliteStorage,
} from "./sqlite-storage.js";

const SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

function resolveFilePath(source: Uint8Array | InquirySqliteSource, action: "inspect" | "open"): string {
	const filePath = source instanceof Uint8Array ? undefined : source.filePath;
	if (!filePath || !filePath.trim()) {
		throw new Error(`Read-only Inquiry SQLite ${action} requires a file path`);
	}
	return filePath;
}

function assertNoActiveSidecars(filePath: string): void {
	for (const suffix of SIDECAR_SUFFIXES) {
		const sidecar = `${filePath}${suffix}`;
		try {
			lstatSync(sidecar);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			throw error;
		}
		throw new Error(`Inquiry ledger has an active SQLite sidecar: ${sidecar}`);
	}
}

function openImmutable(filePath: string): DatabaseSync {
	assertNoActiveSidecars(filePath);
	return new DatabaseSync(`${pathToFileURL(filePath).href}?immutable=1`, { readOnly: true });
}

/** Read-only `node:sqlite` engine for `index.readonly.mjs`: zero filesystem write imports. */
export function createReadOnlyInquirySqliteEngine(): InquirySqliteEngine {
	return {
		inspect(source) {
			const filePath = resolveFilePath(source, "inspect");
			const connection = createNodeSqliteConnection(openImmutable(filePath));
			try {
				const meta = readInquirySqliteMetadata(connection);
				return { projectId: meta.project_id, schemaVersion: meta.schema_version, revision: meta.revision };
			} finally {
				connection.close();
			}
		},
		open(projectId, source) {
			if (!projectId.trim()) throw new Error("Inquiry projectId cannot be empty");
			const filePath = source === undefined ? undefined : resolveFilePath(source, "open");
			const database = filePath !== undefined ? openImmutable(filePath) : new DatabaseSync(":memory:");
			const connection = createNodeSqliteConnection(database);
			const storage = new CanonicalSqliteInquiryStorage(projectId, connection, { readOnly: true });
			return toManagedSqliteStorage(storage, connection, async () => {
				throw new Error("Read-only Inquiry SQLite storage cannot export bytes");
			});
		},
	};
}
