export interface LocalEmbedDiagnostics {
	readonly embedCallCount: number;
	readonly embedTimeoutCount: number;
	readonly embedTimeoutRate: number;
	readonly cacheHitCount: number;
	readonly inFlightDedupCount: number;
}

export class LruVectorCache {
	private readonly map = new Map<string, number[]>();
	constructor(private readonly capacity: number) {}

	get(key: string): number[] | undefined {
		const value = this.map.get(key);
		if (!value) return undefined;
		this.map.delete(key);
		this.map.set(key, value);
		return value;
	}

	set(key: string, value: number[]): void {
		if (this.capacity <= 0) return;
		if (this.map.has(key)) this.map.delete(key);
		this.map.set(key, value);
		while (this.map.size > this.capacity) {
			const oldest = this.map.keys().next().value;
			if (oldest === undefined) break;
			this.map.delete(oldest);
		}
	}

	size(): number {
		return this.map.size;
	}

	clear(): void {
		this.map.clear();
	}
}

export function normalizeCacheText(text: string): string {
	return text.replaceAll("\r\n", "\n").trim();
}

export function isTimeoutError(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	return /timed?\s*out/i.test(error.message) || error.name === "TimeoutError";
}

interface Waiter {
	readonly resolve: (vector: number[]) => void;
	readonly reject: (error: Error) => void;
	readonly cleanup: () => void;
}

interface SharedTask {
	readonly controller: AbortController;
	readonly waiters: Set<Waiter>;
	settled: boolean;
}

/**
 * Coordinates LRU caching, concurrent in-flight deduplication, reference-counted cancellation,
 * and timeout/hit diagnostics for local embedding requests (PM-417).
 */
export class LocalEmbedCoordinator {
	private readonly cache: LruVectorCache;
	private readonly inFlight = new Map<string, SharedTask>();
	private embedCallCount = 0;
	private embedTimeoutCount = 0;
	private cacheHitCount = 0;
	private inFlightDedupCount = 0;

	constructor(cacheCapacity: number) {
		this.cache = new LruVectorCache(Math.max(64, cacheCapacity));
	}

	getCacheSize(): number {
		return this.cache.size();
	}

	clearCache(): void {
		this.cache.clear();
	}

	getDiagnostics(): LocalEmbedDiagnostics {
		const rate = this.embedCallCount > 0 ? this.embedTimeoutCount / this.embedCallCount : 0;
		return {
			embedCallCount: this.embedCallCount,
			embedTimeoutCount: this.embedTimeoutCount,
			embedTimeoutRate: Math.round(rate * 10_000) / 10_000,
			cacheHitCount: this.cacheHitCount,
			inFlightDedupCount: this.inFlightDedupCount,
		};
	}

	recordCall(): void {
		this.embedCallCount += 1;
	}

	recordTimeout(): void {
		this.embedTimeoutCount += 1;
	}

	cancelAll(reason: Error): void {
		for (const [key, task] of this.inFlight) {
			this.inFlight.delete(key);
			task.settled = true;
			task.controller.abort(reason);
			for (const waiter of task.waiters) {
				waiter.cleanup();
				waiter.reject(reason);
			}
			task.waiters.clear();
		}
	}

	/**
	 * Resolves one key from cache, an existing in-flight shared task, or by starting a new shared task.
	 * A single caller's abort/timeout only removes that waiter; the underlying task is aborted ONLY
	 * when all active waiters have cancelled.
	 */
	async resolveKey(
		key: string,
		compute: (signal: AbortSignal) => Promise<number[]>,
		opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly countTimeout?: boolean },
	): Promise<{ vector: number[]; fromCache: boolean }> {
		if (opts.signal?.aborted) {
			const reason =
				opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Local embedding aborted");
			if (opts.countTimeout !== false && isTimeoutError(reason)) this.embedTimeoutCount += 1;
			throw reason;
		}
		const cached = this.cache.get(key);
		if (cached) {
			this.cacheHitCount += 1;
			return { vector: cached.slice(), fromCache: true };
		}

		let task = this.inFlight.get(key);
		if (task) {
			this.inFlightDedupCount += 1;
		} else {
			task = { controller: new AbortController(), waiters: new Set(), settled: false };
			this.inFlight.set(key, task);
			this.startSharedTask(key, task, compute);
		}

		const vector = await this.attachWaiter(key, task, opts);
		return { vector: vector.slice(), fromCache: false };
	}

	private startSharedTask(
		key: string,
		task: SharedTask,
		compute: (signal: AbortSignal) => Promise<number[]>,
	): void {
		void Promise.resolve()
			.then(() => compute(task.controller.signal))
			.then(
				(vector) => {
					if (this.inFlight.get(key) === task) this.inFlight.delete(key);
					task.settled = true;
					this.cache.set(key, vector);
					for (const waiter of task.waiters) {
						waiter.cleanup();
						waiter.resolve(vector);
					}
					task.waiters.clear();
				},
				(error: unknown) => {
					if (this.inFlight.get(key) === task) this.inFlight.delete(key);
					task.settled = true;
					const err = error instanceof Error ? error : new Error(String(error));
					for (const waiter of task.waiters) {
						waiter.cleanup();
						waiter.reject(err);
					}
					task.waiters.clear();
				},
			);
	}

	private attachWaiter(
		key: string,
		task: SharedTask,
		opts: { readonly signal?: AbortSignal; readonly timeoutMs?: number; readonly countTimeout?: boolean },
	): Promise<number[]> {
		return new Promise<number[]>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | null = null;
			const detach = (err: Error, timedOut: boolean) => {
				if (!task.waiters.has(waiter)) return;
				task.waiters.delete(waiter);
				waiter.cleanup();
				if (timedOut && opts.countTimeout !== false) this.embedTimeoutCount += 1;
				reject(err);
				if (task.waiters.size === 0 && !task.settled) {
					if (this.inFlight.get(key) === task) this.inFlight.delete(key);
					task.settled = true;
					task.controller.abort(err);
				}
			};
			const onAbort = () => {
				const reason =
					opts.signal?.reason instanceof Error
						? opts.signal.reason
						: new Error("Local embedding request aborted");
				detach(reason, isTimeoutError(reason));
			};
			const waiter: Waiter = {
				resolve,
				reject,
				cleanup: () => {
					if (timer) clearTimeout(timer);
					timer = null;
					opts.signal?.removeEventListener("abort", onAbort);
				},
			};
			task.waiters.add(waiter);
			opts.signal?.addEventListener("abort", onAbort, { once: true });
			if (typeof opts.timeoutMs === "number" && opts.timeoutMs > 0) {
				timer = setTimeout(() => {
					detach(new Error(`Local embedding request timed out after ${opts.timeoutMs}ms`), true);
				}, opts.timeoutMs);
				timer.unref?.();
			}
		});
	}
}
