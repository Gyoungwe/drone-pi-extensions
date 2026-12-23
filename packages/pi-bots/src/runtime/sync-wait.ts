export const DEFAULT_BOUNDED_WAIT_MS = 90_000;
export const MAX_BOUNDED_WAIT_MS = 120_000;
export const DEFAULT_SYNC_WAIT_CAP_MS = 300_000;
export const DEFAULT_SYNC_STALL_MS = 90_000;

export interface WaitPolicy {
	readonly mode: "async" | "bounded" | "sync";
	readonly capMs: number;
	readonly idleMs: number;
}

export interface ActivityNotifier {
	readonly notify: () => void;
	readonly subscribe: (listener: () => void) => () => void;
}

export function createActivityNotifier(): ActivityNotifier {
	const listeners = new Set<() => void>();
	return {
		notify() {
			for (const listener of listeners) listener();
		},
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
	};
}

function finiteMs(value: number | undefined, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function resolveWaitPolicy(input: {
	waitMode?: "async" | "bounded" | "sync";
	waitMs?: number;
	stallAfterMs?: number;
}): WaitPolicy {
	if (input.waitMode === "async" || input.waitMs === 0) {
		return { mode: "async", capMs: 0, idleMs: 0 };
	}
	if (input.waitMode === "sync") {
		const requestedCap = finiteMs(input.waitMs, DEFAULT_SYNC_WAIT_CAP_MS);
		const capMs = Math.min(DEFAULT_SYNC_WAIT_CAP_MS, Math.max(0, requestedCap));
		const requestedIdle = Math.min(
			finiteMs(input.stallAfterMs, DEFAULT_SYNC_STALL_MS),
			DEFAULT_SYNC_STALL_MS,
		);
		const idleMs = Math.min(capMs, Math.max(1, requestedIdle));
		return { mode: "sync", capMs, idleMs };
	}
	const capMs = Math.min(MAX_BOUNDED_WAIT_MS, Math.max(0, finiteMs(input.waitMs, DEFAULT_BOUNDED_WAIT_MS)));
	return { mode: "bounded", capMs, idleMs: capMs };
}

export interface WaitOutcomeResult<T> {
	readonly outcome?: T;
	readonly reason: "settled" | "async" | "timeout" | "stall" | "aborted";
}

export async function waitForChildOutcome<T>(options: {
	settled: Promise<T>;
	policy: WaitPolicy;
	signal?: AbortSignal;
	subscribeActivity?: (listener: () => void) => () => void;
	onAbort?: () => void;
}): Promise<WaitOutcomeResult<T>> {
	const { settled, policy, signal, subscribeActivity, onAbort } = options;
	if (policy.mode === "async" || policy.capMs === 0) {
		return { reason: "async" };
	}
	if (signal?.aborted) {
		onAbort?.();
		return { reason: "aborted" };
	}
	return new Promise<WaitOutcomeResult<T>>((resolve, reject) => {
		let done = false;
		let capTimer: ReturnType<typeof setTimeout> | undefined;
		let idleTimer: ReturnType<typeof setTimeout> | undefined;
		let unsubscribeActivity: (() => void) | undefined;

		const cleanup = () => {
			if (capTimer !== undefined) clearTimeout(capTimer);
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			unsubscribeActivity?.();
			signal?.removeEventListener("abort", handleAbort);
		};

		const finish = (result: WaitOutcomeResult<T>) => {
			if (done) return;
			done = true;
			cleanup();
			resolve(result);
		};

		const handleAbort = () => {
			if (done) return;
			done = true;
			cleanup();
			try {
				onAbort?.();
				resolve({ reason: "aborted" });
			} catch (error) {
				reject(error);
			}
		};

		const resetIdleTimer = () => {
			if (done || policy.mode !== "sync" || policy.idleMs >= policy.capMs) return;
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			idleTimer = setTimeout(() => finish({ reason: "stall" }), policy.idleMs);
		};

		capTimer = setTimeout(() => finish({ reason: "timeout" }), policy.capMs);
		resetIdleTimer();
		if (policy.mode === "sync" && subscribeActivity) {
			unsubscribeActivity = subscribeActivity(resetIdleTimer);
		}
		signal?.addEventListener("abort", handleAbort, { once: true });

		void settled.then(
			(outcome) => finish({ outcome, reason: "settled" }),
			() => finish({ reason: "settled" }),
		);
	});
}
