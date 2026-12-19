import { errorMessage } from "@gyoungwe/node-runtime/error-message";
import { getRuntimeState } from "../runtime/state.js";

/**
 * A member-finish write that fails (ledger busy past busy_timeout, transaction rejected) would leave
 * the member `working` and its claimed/running steps stuck. The failure is rethrown so the caller can
 * surface it, and the write is kept and replayed on the next scheduling call (#548).
 */
export function runMemberFinish(key: string, run: () => void): void {
	const pending = getRuntimeState().pendingMemberFinishes;
	pending.delete(key);
	try {
		run();
	} catch (error) {
		pending.set(key, { run, lastError: errorMessage(error) });
		throw error;
	}
}

/** A new run of the same member supersedes its stale finish: that run's own finish releases what it holds. */
export function supersedeMemberFinish(key: string): void {
	getRuntimeState().pendingMemberFinishes.delete(key);
}

/** Replays deferred member finishes; returns `key: error` for each that still fails (kept for the next call). */
export function retryPendingMemberFinishes(): string[] {
	const pending = getRuntimeState().pendingMemberFinishes;
	const failures: string[] = [];
	for (const [key, entry] of pending) {
		try {
			entry.run();
			pending.delete(key);
		} catch (error) {
			entry.lastError = errorMessage(error);
			failures.push(`${key}: ${entry.lastError}`);
		}
	}
	return failures;
}
