import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { stripBom } from "@gyoungwe/node-runtime/json-guard";
import { isPathWithin } from "@gyoungwe/node-runtime/path-safety";
import { stripControlAndInvisible } from "@gyoungwe/node-runtime/text-safety";
import { getPiBotsPaths } from "../paths.js";
import { hasOwnDangerousKey } from "../types-receipt-validate.js";

export { hasOwnDangerousKey };

const DANGEROUS_PROP_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function stripDangerousKeys(rec: Rec | null | undefined): Rec {
	if (!rec) return {};
	const out: Rec = {};
	for (const key of Object.keys(rec)) {
		if (!DANGEROUS_PROP_KEYS.has(key)) out[key] = rec[key];
	}
	return out;
}

export const MAX_PLAN_SQLITE_BYTES = 64 * 1024 * 1024;
export const MAX_PLAN_LEDGER_BYTES = 16 * 1024 * 1024;
export const MAX_RUNS_LEDGER_BYTES = 4 * 1024 * 1024;
export const MAX_HANDOFF_LEDGER_BYTES = 512 * 1024;
export const MAX_MESSAGES_LEDGER_BYTES = 8 * 1024 * 1024;

export type Rec = Record<string, unknown>;

export interface StoreReadDiagnostic {
	readonly code: "file_too_large" | "unsafe_path" | "read_failed";
	readonly filePath: string;
	readonly sizeBytes?: number;
	readonly maxBytes: number;
	readonly message: string;
}

export type PlanStoreSafetyResult =
	| { readonly ok: false }
	| { readonly ok: true; readonly mode: "none" }
	| {
			readonly ok: true;
			readonly mode: "sqlite";
			readonly storeDir: string;
			readonly filePath: string;
			readonly hasWal: boolean;
	  }
	| { readonly ok: true; readonly mode: "ledger"; readonly storeDir: string; readonly filePath: string };

export type BoundedJsonReadResult =
	| { readonly ok: true; readonly missing: false; readonly value: unknown }
	| { readonly ok: true; readonly missing: true }
	| { readonly ok: false; readonly diagnostic: StoreReadDiagnostic };

const OPEN_NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const OPEN_NONBLOCK = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;

export const asRec = (value: unknown): Rec | null =>
	value && typeof value === "object" && !Array.isArray(value) ? (value as Rec) : null;

export const asStr = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim() ? value.trim() : undefined;

export const asNum = (value: unknown, fallback = 0): number =>
	typeof value === "number" && Number.isFinite(value) ? value : fallback;

export const normKey = (raw: string): string => stripControlAndInvisible(raw).trim().toLowerCase();

export const isIsolatedVisibility = (value: unknown): boolean =>
	typeof value === "string" && normKey(value) === "isolated";

export function isMarkedIsolated(raw: Rec | null | undefined): boolean {
	if (!raw) return false;
	const iso = raw.isolated;
	if (iso === true || iso === 1) return true;
	if (typeof iso === "string") {
		const normalized = normKey(iso);
		if (normalized === "true" || normalized === "1" || normalized === "isolated") return true;
	}
	return isIsolatedVisibility(raw.blindVisibility) || isIsolatedVisibility(raw.blind_visibility);
}

export function parsePayloadJson(raw: unknown): Rec | null {
	if (raw === undefined || raw === null) return null;
	if (typeof raw !== "string") throw new Error("Corrupt payload_json column");
	const parsed = asRec(JSON.parse(stripBom(raw)) as unknown);
	if (!parsed) throw new Error("Invalid payload_json record");
	return parsed;
}

export const isOptionalLedgerCollection = (raw: unknown): boolean =>
	raw === undefined || Array.isArray(raw) || Boolean(asRec(raw));

export function collectStringCandidates(...values: unknown[]): string[] {
	const out: string[] = [];
	const push = (val: unknown): void => {
		if (typeof val === "string") {
			const clean = stripControlAndInvisible(val).trim();
			if (clean) out.push(clean);
			return;
		}
		if (Array.isArray(val)) for (const item of val) push(item);
	};
	for (const val of values) push(val);
	return out;
}

export function extractRecordList(raw: unknown): Rec[] {
	const items = Array.isArray(raw) ? raw : Object.values(asRec(raw) ?? {});
	return items.flatMap((entry) => {
		const rec = asRec(entry);
		return rec ? [rec] : [];
	});
}

export function groupByPlanId(raw: unknown): Map<string, Rec[]> {
	const grouped = new Map<string, Rec[]>();
	for (const rec of extractRecordList(raw)) {
		const planId = asStr(rec.planId ?? rec.plan_id);
		if (!planId) continue;
		const list = grouped.get(planId);
		if (list) list.push(rec);
		else grouped.set(planId, [rec]);
	}
	return grouped;
}

export function foldProjectPathKey(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.includes("\0") || !isAbsolute(trimmed)) return "";
	let normalized = normalize(trimmed);
	if (normalized.length > 1) normalized = normalized.replace(/[/\\]+$/u, "");
	const nfc = normalized.normalize("NFC");
	return process.platform === "darwin" || process.platform === "win32" ? nfc.toLowerCase() : nfc;
}

export function canonicalizeProjectDirSync(raw: unknown): string | null {
	if (typeof raw !== "string" || raw.includes("\0")) return null;
	const trimmed = raw.trim();
	if (!trimmed || !isAbsolute(trimmed)) return null;
	let cur = resolve(trimmed);
	const tail: string[] = [];
	for (;;) {
		try {
			return foldProjectPathKey(resolve(realpathSync(cur), ...tail)) || null;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
			const parent = dirname(cur);
			if (parent === cur) return foldProjectPathKey(resolve(trimmed)) || null;
			tail.unshift(basename(cur));
			cur = parent;
		}
	}
}

export function areSameProjectDirsSync(a: string, b: string): boolean {
	const keyA = canonicalizeProjectDirSync(a);
	const keyB = canonicalizeProjectDirSync(b);
	return Boolean(keyA && keyB && keyA === keyB);
}

export const entryExistsNoFollow = (filePath: string): boolean =>
	Boolean(lstatSync(filePath, { throwIfNoEntry: false }));

export function resolveSafeDir(dirPath: string): string | null {
	try {
		const resolved = resolve(dirPath);
		const st = lstatSync(resolved, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
		return realpathSync(resolved);
	} catch {
		return null;
	}
}

export function resolveSafeStoreDir(agentDir?: string): string | null {
	const paths = getPiBotsPaths(agentDir);
	const base = resolveSafeDir(paths.agentDir);
	const store = base ? resolveSafeDir(paths.dataDir) : null;
	return base && store && isPathWithin(store, base) ? store : null;
}

export function resolveExistingStoreDir(
	agentDir: string | undefined,
	maxBytes: number,
	diagnostics: StoreReadDiagnostic[],
):
	| { readonly ok: true; readonly missing: true }
	| { readonly ok: true; readonly missing: false; readonly storeDir: string }
	| { readonly ok: false } {
	const paths = getPiBotsPaths(agentDir);
	const baseSt = lstatSync(paths.agentDir, { throwIfNoEntry: false });
	if (!baseSt) return { ok: true, missing: true };
	if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) {
		diagnostics.push({
			code: "unsafe_path",
			filePath: paths.agentDir,
			maxBytes,
			message: "Unsafe agent dir",
		});
		return { ok: false };
	}
	const dirSt = lstatSync(paths.dataDir, { throwIfNoEntry: false });
	if (!dirSt) return { ok: true, missing: true };
	if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
		diagnostics.push({ code: "unsafe_path", filePath: paths.dataDir, maxBytes, message: "Unsafe store dir" });
		return { ok: false };
	}
	const storeDir = resolveSafeStoreDir(agentDir);
	if (!storeDir) {
		diagnostics.push({
			code: "unsafe_path",
			filePath: paths.dataDir,
			maxBytes,
			message: "Store dir failed confinement check",
		});
		return { ok: false };
	}
	return { ok: true, missing: false, storeDir };
}

function isSafeRegularFileWithinLimit(storeDir: string, filePath: string, maxBytes: number): boolean {
	const st = lstatSync(filePath, { throwIfNoEntry: false });
	if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return false;
	try {
		return isPathWithin(realpathSync(filePath), storeDir);
	} catch {
		return false;
	}
}

/** Fail-closed check for whether `<agentDir>/pi-bots` has plan store files (returns true on symlink/non-dir). */
export function hasPlanStoreFiles(agentDir?: string): boolean {
	const paths = getPiBotsPaths(agentDir);
	const baseSt = lstatSync(paths.agentDir, { throwIfNoEntry: false });
	if (baseSt && (baseSt.isSymbolicLink() || !baseSt.isDirectory())) return true;
	if (!baseSt) return false;
	const dirSt = lstatSync(paths.dataDir, { throwIfNoEntry: false });
	if (dirSt && (dirSt.isSymbolicLink() || !dirSt.isDirectory())) return true;
	if (!dirSt) return false;
	return (
		entryExistsNoFollow(join(paths.dataDir, "plans.sqlite")) ||
		entryExistsNoFollow(join(paths.dataDir, "plans.sqlite-wal")) ||
		entryExistsNoFollow(join(paths.dataDir, "plans.sqlite-shm")) ||
		entryExistsNoFollow(join(paths.dataDir, "plans-ledger.json"))
	);
}

export function inspectPlanStoreSafety(agentDir?: string): PlanStoreSafetyResult {
	const dirRes = resolveExistingStoreDir(agentDir, MAX_PLAN_SQLITE_BYTES, []);
	if (!dirRes.ok) return { ok: false };
	if (dirRes.missing) return { ok: true, mode: "none" };
	const { storeDir } = dirRes;
	const sqlitePath = join(storeDir, "plans.sqlite");
	const hasSqlite = entryExistsNoFollow(sqlitePath);
	const hasWal = entryExistsNoFollow(`${sqlitePath}-wal`);
	const hasShm = entryExistsNoFollow(`${sqlitePath}-shm`);
	if (hasSqlite || hasWal || hasShm) {
		if (!hasSqlite || !isSafeRegularFileWithinLimit(storeDir, sqlitePath, MAX_PLAN_SQLITE_BYTES)) {
			return { ok: false };
		}
		if (hasWal && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-wal`, MAX_PLAN_SQLITE_BYTES)) {
			return { ok: false };
		}
		if (hasShm && !isSafeRegularFileWithinLimit(storeDir, `${sqlitePath}-shm`, MAX_PLAN_SQLITE_BYTES)) {
			return { ok: false };
		}
		return { ok: true, mode: "sqlite", storeDir, filePath: sqlitePath, hasWal: hasWal || hasShm };
	}
	const ledgerPath = join(storeDir, "plans-ledger.json");
	if (!entryExistsNoFollow(ledgerPath)) return { ok: true, mode: "none" };
	if (!isSafeRegularFileWithinLimit(storeDir, ledgerPath, MAX_PLAN_LEDGER_BYTES)) return { ok: false };
	return { ok: true, mode: "ledger", storeDir, filePath: ledgerPath };
}

export function openReadOnlyPlanSqlite(filePath: string, hasWal: boolean): DatabaseSync {
	const target = hasWal
		? filePath
		: Object.assign(pathToFileURL(filePath), { search: "?mode=ro&immutable=1" });
	return new DatabaseSync(target, { readOnly: true, timeout: 1500 });
}

function readBoundedFd(fd: number, maxBytes: number): { text?: string; oversizedBytes?: number } {
	const chunks: Buffer[] = [];
	const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
	let total = 0;
	for (;;) {
		const readBytes = readSync(fd, scratch, 0, Math.min(scratch.length, maxBytes + 1 - total), null);
		if (readBytes <= 0) break;
		total += readBytes;
		if (total > maxBytes) return { oversizedBytes: total };
		chunks.push(Buffer.from(scratch.subarray(0, readBytes)));
	}
	return { text: Buffer.concat(chunks, total).toString("utf8") };
}

function failRead(
	diagnostics: StoreReadDiagnostic[] | undefined,
	diagnostic: StoreReadDiagnostic,
): { readonly ok: false; readonly diagnostic: StoreReadDiagnostic } {
	diagnostics?.push(diagnostic);
	return { ok: false, diagnostic };
}

export function readJsonBoundedSync(
	filePath: string,
	maxBytes: number,
	diagnostics?: StoreReadDiagnostic[],
): BoundedJsonReadResult {
	let fd: number | undefined;
	try {
		fd = openSync(filePath, constants.O_RDONLY | OPEN_NOFOLLOW | OPEN_NONBLOCK);
		const st = fstatSync(fd);
		if (!st.isFile()) {
			return failRead(diagnostics, {
				code: "unsafe_path",
				filePath,
				maxBytes,
				message: "Target is not a regular file",
			});
		}
		if (st.size > maxBytes) {
			return failRead(diagnostics, {
				code: "file_too_large",
				filePath,
				sizeBytes: st.size,
				maxBytes,
				message: `File exceeds ${maxBytes} bytes (${st.size} bytes)`,
			});
		}
		const read = readBoundedFd(fd, maxBytes);
		if (read.oversizedBytes !== undefined) {
			return failRead(diagnostics, {
				code: "file_too_large",
				filePath,
				sizeBytes: read.oversizedBytes,
				maxBytes,
				message: `File stream exceeded ${maxBytes} bytes`,
			});
		}
		return { ok: true, missing: false, value: JSON.parse(stripBom(read.text ?? "")) as unknown };
	} catch (error) {
		const err = error as NodeJS.ErrnoException;
		if (err.code === "ENOENT") return { ok: true, missing: true };
		return failRead(diagnostics, {
			code: err.code === "ELOOP" ? "unsafe_path" : "read_failed",
			filePath,
			maxBytes,
			message: error instanceof Error ? error.message : String(error),
		});
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}
