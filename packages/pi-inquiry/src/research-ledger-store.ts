import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { withFileLock } from "@gyoungwe/node-runtime/file-lock";
import { writeJsonAtomic } from "@gyoungwe/node-runtime/fs-atomic";
import {
	assertNoSymlinkSegments,
	resolveTrustedDir,
	resolveTrustedPath,
} from "@gyoungwe/node-runtime/path-safety";
import {
	createEmptyResearchLedger,
	readLedgerFromDisk,
	setResearchLedgerCacheEntry,
} from "./research-ledger-read.js";
import {
	RESEARCH_LEDGER_MAX_BYTES,
	RESEARCH_LEDGER_REL_PATH,
	type ResearchLedger,
	validateResearchLedger,
} from "./research-ledger-schema.js";

export {
	clearResearchLedgerCache,
	createEmptyResearchLedger,
	formatResearchLedgerContext,
	nextLedgerId,
	readResearchLedger,
	resolveResearchLedgerPath,
} from "./research-ledger-read.js";

async function resolveTrustedWriteTarget(cwd: string): Promise<string> {
	await assertNoSymlinkSegments(cwd, RESEARCH_LEDGER_REL_PATH, "research ledger");
	const target = await resolveTrustedPath(
		cwd,
		RESEARCH_LEDGER_REL_PATH,
		"researchLedgerPath",
		"trusted workspace",
	);
	await mkdir(dirname(target), { recursive: true });
	await resolveTrustedDir(cwd, dirname(target), "researchLedgerPath", "trusted workspace");
	return target;
}

/** Concurrency-safe locked read-modify-write for `<workspace>/.pi/drone/inquiry/research-ledger.json`. */
export async function mutateResearchLedger<T>(
	cwd: string,
	mutator: (
		current: ResearchLedger,
	) =>
		| Promise<{ readonly ledger: ResearchLedger; readonly result: T }>
		| { readonly ledger: ResearchLedger; readonly result: T },
): Promise<{ readonly ledger: ResearchLedger; readonly result: T; readonly path: string }> {
	const target = await resolveTrustedWriteTarget(cwd);
	const canonicalRoot = await realpath(cwd);
	const lockPath = `${target}.lock`;
	return withFileLock(lockPath, async () => {
		const current = (await readLedgerFromDisk(cwd, false)) ?? createEmptyResearchLedger(canonicalRoot);
		const { ledger: nextLedger, result } = await mutator(current);
		validateResearchLedger(nextLedger);
		const serialized = `${JSON.stringify(nextLedger, null, 2)}\n`;
		if (Buffer.byteLength(serialized, "utf8") > RESEARCH_LEDGER_MAX_BYTES) {
			throw new Error(`Research ledger exceeds maximum size (${RESEARCH_LEDGER_MAX_BYTES} bytes)`);
		}
		await writeJsonAtomic(target, nextLedger, { verify: true });
		const info = await lstat(target);
		setResearchLedgerCacheEntry(target, info.mtimeMs, info.size, nextLedger);
		return { ledger: nextLedger, result, path: target };
	});
}
