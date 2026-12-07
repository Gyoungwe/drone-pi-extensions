import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { KnowledgeBinding, KnowledgeConfigApi } from "./config.js";
import type { KnowledgeRuntimeHost, KnowledgeWorkerLifecycleStage } from "./runtime-host.js";
import type { KnowledgeServiceTransport, KnowledgeServiceTransportFactory } from "./service-transport.js";
import { createKnowledgeWorkerTransportFactory } from "./worker-transport.js";
import type { KnowledgeWriterLease, KnowledgeWriterLeaseInput } from "./writer-lease.js";

const SHARED_WORKER_POOL_KEY = Symbol.for("@gyoungwe/pi-knowledge.shared-worker-pool.v1");

interface SharedWorkerEntry {
	readonly key: string;
	readonly transport: KnowledgeServiceTransport;
	readonly uiInvalidators: Set<() => void>;
	refCount: number;
	closingPromise: Promise<void> | null;
}

type SharedWorkerRegistry = Map<string, SharedWorkerEntry>;

function sharedWorkerRegistry(): SharedWorkerRegistry {
	const holder = globalThis as Record<PropertyKey, unknown>;
	const existing = holder[SHARED_WORKER_POOL_KEY];
	if (existing instanceof Map) return existing as SharedWorkerRegistry;
	const created: SharedWorkerRegistry = new Map();
	holder[SHARED_WORKER_POOL_KEY] = created;
	return created;
}

function canonicalExistingOrResolved(targetPath: string): string {
	try {
		return realpathSync(targetPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return resolve(targetPath);
	}
}

function canonicalIndexPath(indexPath: string): string {
	try {
		return realpathSync(indexPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return join(canonicalExistingOrResolved(dirname(indexPath)), basename(indexPath));
	}
}

function sharedWorkerKey(cacheRoot: string, vault: string, indexPath: string): string {
	return JSON.stringify([
		canonicalExistingOrResolved(cacheRoot),
		canonicalExistingOrResolved(vault),
		canonicalIndexPath(indexPath),
	]);
}

function requireKnowledgeDirectory(config: Pick<KnowledgeConfigApi, "knowledgeDirectory">): string {
	const value = config.knowledgeDirectory();
	if (!value) throw new Error("No application knowledge directory");
	return value;
}

class SharedWorkerTransportHandle implements KnowledgeServiceTransport {
	private handleClosed = false;
	private handleClosing = false;
	private closePromise: Promise<void> | null = null;

	constructor(
		private readonly registry: SharedWorkerRegistry,
		private readonly entry: SharedWorkerEntry,
		private readonly invalidateKnowledgeUi: () => void,
	) {}

	get closed(): boolean {
		return this.handleClosed || this.entry.transport.closed;
	}

	get closing(): boolean {
		return this.handleClosing || this.entry.transport.closing;
	}

	get lifecycle(): KnowledgeWorkerLifecycleStage {
		return this.entry.transport.lifecycle;
	}

	set lifecycle(value: KnowledgeWorkerLifecycleStage) {
		this.entry.transport.lifecycle = value;
	}

	get metadata() {
		return this.entry.transport.metadata;
	}

	get version(): string {
		return this.entry.transport.version;
	}

	get pendingRequestCount(): number {
		return this.entry.transport.pendingRequestCount;
	}

	waitUntilReady(): Promise<{ version: string }> {
		if (this.handleClosed) return Promise.reject(new Error("Knowledge service is closed"));
		return this.entry.transport.waitUntilReady();
	}

	request(operation: string, input: Record<string, unknown> = {}): Promise<unknown> {
		if (this.handleClosed || (this.handleClosing && operation !== "close")) {
			return Promise.reject(new Error("Knowledge service is closed"));
		}
		return this.entry.transport.request(operation, input);
	}

	prepareUnload(): { pendingRequests: number; version: string } {
		this.handleClosing = true;
		return {
			pendingRequests: this.entry.transport.pendingRequestCount,
			version: this.entry.transport.version,
		};
	}

	close(): Promise<void> {
		if (this.closePromise) return this.closePromise;
		this.handleClosing = true;
		this.handleClosed = true;
		this.entry.uiInvalidators.delete(this.invalidateKnowledgeUi);
		this.entry.refCount = Math.max(0, this.entry.refCount - 1);
		if (this.entry.refCount > 0) {
			this.closePromise = Promise.resolve();
			return this.closePromise;
		}
		if (this.entry.transport.closed) {
			// Underlying worker already exited/crashed and released its OS lease; allow clean recovery drain.
			this.forget();
			this.closePromise = Promise.resolve();
			return this.closePromise;
		}
		// Stay registered until exit so `settle` lets the next owner wait for the lease.
		this.entry.closingPromise ??= this.entry.transport.close().finally(() => this.forget());
		this.closePromise = this.entry.closingPromise;
		return this.closePromise;
	}

	private forget(): void {
		if (this.registry.get(this.entry.key) === this.entry) this.registry.delete(this.entry.key);
	}
}

/**
 * In-process ref-counted coordinator for SQLite worker transports and OS writer leases.
 * Multiple AgentSessions in the same process share one worker and one OS `.lock` per
 * canonical `(cacheRoot, vault, indexPath)` while preserving strict fail-closed cross-process locking.
 */
export function createSharedKnowledgeWorkerTransportFactory(
	runtime: KnowledgeRuntimeHost,
	config: Pick<KnowledgeConfigApi, "knowledgeDirectory">,
	invalidateKnowledgeUi: () => void,
	acquireWriterLease: (input: KnowledgeWriterLeaseInput) => KnowledgeWriterLease,
): KnowledgeServiceTransportFactory {
	const registry = sharedWorkerRegistry();
	const acquireShared = (binding: KnowledgeBinding, workerVersion?: string): KnowledgeServiceTransport => {
		const cacheRoot = requireKnowledgeDirectory(config);
		const indexPath = join(cacheRoot, binding.vaultId, "index.sqlite");
		const key = sharedWorkerKey(cacheRoot, binding.vault, indexPath);
		const existing = registry.get(key);
		if (existing && !existing.transport.closed && !existing.transport.closing && existing.refCount > 0) {
			existing.refCount += 1;
			existing.uiInvalidators.add(invalidateKnowledgeUi);
			return new SharedWorkerTransportHandle(registry, existing, invalidateKnowledgeUi);
		}
		if (existing) registry.delete(key);
		const uiInvalidators = new Set<() => void>([invalidateKnowledgeUi]);
		let entry: SharedWorkerEntry | null = null;
		const underlyingFactory = createKnowledgeWorkerTransportFactory(
			runtime,
			config,
			() => {
				for (const invalidate of uiInvalidators) invalidate();
			},
			acquireWriterLease,
			{
				onClosed: () => {
					if (entry && registry.get(key) === entry) registry.delete(key);
				},
			},
		);
		const transport = underlyingFactory.create({ binding, workerVersion });
		entry = { key, transport, uiInvalidators, refCount: 1, closingPromise: null };
		registry.set(key, entry);
		return new SharedWorkerTransportHandle(registry, entry, invalidateKnowledgeUi);
	};

	const settle = async (binding: KnowledgeBinding): Promise<void> => {
		const cacheRoot = requireKnowledgeDirectory(config);
		const key = sharedWorkerKey(cacheRoot, binding.vault, join(cacheRoot, binding.vaultId, "index.sqlite"));
		// A failed drain is the previous owner's error; the next lease attempt still fails closed.
		await registry.get(key)?.closingPromise?.catch(() => undefined);
	};

	return {
		metadata: runtime.knowledgeWorkerMetadata,
		resourceKey: (binding) => join(requireKnowledgeDirectory(config), binding.vaultId, "index.sqlite"),
		create: ({ binding, workerVersion }) => acquireShared(binding, workerVersion),
		settle,
	};
}
