import type { KnowledgeBinding } from "./config.js";
import type { ReviewModeReader } from "./review-policy.js";
import type {
	KnowledgeRuntimeHost,
	KnowledgeWorkerLifecycleStage,
	ProcessEventEmitter,
} from "./runtime-host.js";
import { embedTexts } from "./semantic-provider.js";
import type { SemanticConfig, SemanticSettingsApi } from "./semantic-settings.js";
import { validateAnswerForService } from "./service-answer.js";
import {
	currentReadEvidenceForService,
	deliveryReceiptForService,
	evidenceReceiptsForService,
	getSemanticSettingsForService,
	rebuildSemanticIndexForService,
	semanticStatusForService,
} from "./service-evidence.js";
import { relatedForMemory } from "./service-memory.js";
import {
	acquirePooledService,
	closePoolServices,
	createPoolCompatibilityHandler,
	notifyPoolKnowledgeChange,
	SERVICE_EVENT,
} from "./service-pool.js";
import { recordReadReceipt } from "./service-read-receipt.js";
import {
	checkKnowledgeTicket,
	citationCandidates,
	ensureAnswerSearch,
	ensureCurrentWikiRead,
	materializeCitations,
	prepareKnowledgeTurn,
	probeKnowledgeTopic,
} from "./service-reads.js";
import { searchKnowledgeNotes } from "./service-search.js";
import type { KnowledgeServiceTransport, KnowledgeServiceTransportFactory } from "./service-transport.js";
import type {
	KnowledgeCheckedTicket,
	KnowledgeDeliveryReceipt,
	KnowledgePooledService,
	KnowledgeSearchOptions,
	KnowledgeSemanticCandidateProvider,
	KnowledgeServiceConfig,
	KnowledgeServiceDependencies,
	KnowledgeServiceHost,
	KnowledgeServiceOptions,
	KnowledgeServicePoolRecord,
	KnowledgeTicketState,
} from "./service-types.js";
import { assertCurrentBinding } from "./service-types.js";
import type { KnowledgeWorkerResponse } from "./service-worker-responses.js";
import { createKnowledgeWorkerTransportFactory } from "./worker-transport.js";

export type { KnowledgeServiceConfig } from "./service-types.js";

class KnowledgeServiceImpl {
	readonly binding: KnowledgeBinding;
	readonly semanticCandidateProvider: KnowledgeSemanticCandidateProvider | null;
	readonly tickets = new Map<string, KnowledgeTicketState>();
	readonly deps: KnowledgeServiceDependencies;
	readonly transport: KnowledgeServiceTransport;
	closePromise: Promise<void> | null = null;

	constructor(
		binding: KnowledgeBinding,
		options: KnowledgeServiceOptions = {},
		deps?: KnowledgeServiceDependencies,
	) {
		if (!deps) throw new Error("KnowledgeService requires an owner dependency bundle");
		this.deps = deps;
		this.binding = binding;
		this.semanticCandidateProvider =
			typeof options.semanticCandidateProvider === "function" ? options.semanticCandidateProvider : null;
		this.transport = deps.transportFactory.create({ binding, workerVersion: options.workerVersion });
	}
	get closed() {
		return this.transport.closed;
	}
	get closing() {
		return this.transport.closing;
	}
	get lifecycle(): KnowledgeWorkerLifecycleStage {
		return this.transport.lifecycle;
	}
	set lifecycle(value: KnowledgeWorkerLifecycleStage) {
		this.transport.lifecycle = value;
	}
	get workerVersion() {
		return this.transport.version;
	}
	get workerMetadata() {
		return this.transport.metadata;
	}
	get pendingRequestCount() {
		return this.transport.pendingRequestCount;
	}
	waitUntilReady() {
		return this.transport.waitUntilReady();
	}
	async healthCheck() {
		await this.waitUntilReady();
		return this.request("status");
	}
	request<Op extends string>(op: Op, args: Record<string, unknown> = {}) {
		// The worker transport hands payloads over as unknown; the map follows service-types' overloads.
		return this.transport.request(op, args) as Promise<KnowledgeWorkerResponse<Op>>;
	}
	prepare(input: { cwd: string; project?: string | null; query?: string }) {
		return prepareKnowledgeTurn(this, this.deps, input);
	}
	async check(ticket: string, cwd: string): Promise<KnowledgeCheckedTicket> {
		const state: KnowledgeTicketState = await checkKnowledgeTicket(this, this.deps, ticket, cwd);
		return state as KnowledgeCheckedTicket;
	}
	async read(ticket: string, cwd: string, options: Parameters<KnowledgeServiceHost["read"]>[2]) {
		const { path, startLine = 1, maxChars = 5000, expectedHash = null } = options;
		const state = await this.check(ticket, cwd);
		const page = await this.request("read", {
			path,
			project: state.project,
			startLine,
			maxChars: Math.max(200, Math.min(8000, Number(maxChars) || 5000)),
		});
		if (expectedHash && page.hash !== expectedHash)
			throw new Error("source-version-changed: recovery did not create a new read receipt");
		recordReadReceipt(state, path, page);
		return page;
	}
	ensureCurrentWikiRead(ticket: string, cwd: string, state: KnowledgeTicketState, query: string) {
		return ensureCurrentWikiRead(this, ticket, cwd, state, query);
	}
	citationCandidates(ticket: string, cwd: string) {
		return citationCandidates(this, ticket, cwd);
	}
	ensureAnswerSearch(ticket: string, cwd: string, query = "") {
		return ensureAnswerSearch(this, ticket, cwd, query);
	}
	materializeCitations(ticket: string, cwd: string, query = "", options: { refresh?: boolean } = {}) {
		return materializeCitations(this, ticket, cwd, query, options);
	}
	probeTopic(options: { query: string; project?: string | null }) {
		return probeKnowledgeTopic(this, this.deps, options);
	}
	relatedForMemory(options: { query: string; project?: string; limit?: number }) {
		return relatedForMemory(this, this.deps, options);
	}
	// The 0.3.x default stays: an omitted options bag reaches searchKnowledgeNotes without a query.
	search(ticket: string, cwd: string, options = {} as KnowledgeSearchOptions) {
		return searchKnowledgeNotes(this, this.deps, ticket, cwd, options);
	}
	semanticStatus(options: { project?: string | null } = {}) {
		return semanticStatusForService(this, this.deps, options);
	}
	getSemanticSettings() {
		return getSemanticSettingsForService(this, this.deps);
	}
	async testSemanticProvider(
		input: Partial<SemanticConfig>,
		expectedBindingRevision: number,
		options: { signal?: AbortSignal } = {},
	) {
		await assertCurrentBinding(this.deps.config, this.binding);
		if (expectedBindingRevision !== this.binding.revision)
			throw new Error("Semantic provider binding revision is stale");
		// embedTexts runs the single semantic config validator before any request.
		const result = await embedTexts(input, ["drone semantic provider test"], options);
		await assertCurrentBinding(this.deps.config, this.binding);
		return { ok: true, provider: result.provider, model: result.model, dimension: result.dimension };
	}
	rebuildSemanticIndex(options: { limit?: number; project?: string | null; signal?: AbortSignal } = {}) {
		return rebuildSemanticIndexForService(this, this.deps, options);
	}
	evidenceReceipts(ticket: string, cwd: string, paths: string[]) {
		return evidenceReceiptsForService(this, ticket, cwd, paths);
	}
	currentReadEvidence(ticket: string, cwd: string, options: { limit?: number } = {}) {
		return currentReadEvidenceForService(this, this.deps, ticket, cwd, options);
	}
	deliveryReceipt(ticket: string, cwd: string, absolutePath: string) {
		return deliveryReceiptForService(this, ticket, cwd, absolutePath);
	}
	validateAnswer(
		ticket: string,
		cwd: string,
		text: string,
		options: { deliveries?: readonly KnowledgeDeliveryReceipt[] } = {},
	) {
		return validateAnswerForService(this, this.deps, ticket, cwd, text, options);
	}
	close(): Promise<void> {
		if (!this.closePromise)
			this.closePromise = this.transport
				.close()
				.catch((error: unknown) => {
					// Resource close can finish after a caller is revoked. The adapter
					// retains the actual receipt; a subsequent caller must be able to await it.
					this.closePromise = null;
					throw error;
				})
				.finally(() => this.tickets.clear());
		return this.closePromise;
	}
	prepareUnload() {
		return this.transport.prepareUnload();
	}
	drain() {
		return this.close();
	}
	dispose() {
		return this.close();
	}
}

/** The service instance type that callers hold. */
export type KnowledgeService = KnowledgeServiceImpl;

export interface KnowledgeServiceConstructor {
	new (binding: KnowledgeBinding, options?: KnowledgeServiceOptions | string): KnowledgeServiceImpl;
}

/** A pool and all worker callbacks belong to one explicitly supplied owner. */
function createKnowledgeServicePoolApi(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeServiceConfig,
	semantic: SemanticSettingsApi,
	reviewPolicy: ReviewModeReader,
	transportFactory: KnowledgeServiceTransportFactory,
	emitLegacyPeerEvent: ProcessEventEmitter | null,
) {
	const deps: KnowledgeServiceDependencies = {
		runtime,
		config,
		semantic,
		reviewPolicy,
		transportFactory,
		emitLegacyPeerEvent,
	};
	const serviceModule = {};
	const pool = runtime.runtimeSlot<KnowledgeServicePoolRecord>("knowledge", "workerPool", () => {
		const services = new Map<string, KnowledgePooledService>();
		return Object.assign(services, {
			transitions: new Map<string, Promise<KnowledgePooledService>>(),
			requests: new Set<Promise<KnowledgePooledService>>(),
			closing: null,
			disposed: false,
			dispose(): Promise<void> {
				this.disposed = true;
				return closeKnowledgeServices();
			},
		});
	});
	// The proxy supplies `deps`; a legacy string `options` reads as no options.
	const BoundKnowledgeService = new Proxy(KnowledgeServiceImpl, {
		construct(target, args, newTarget) {
			return Reflect.construct(target, [args[0], args[1], deps], newTarget);
		},
	}) as KnowledgeServiceConstructor;
	const receiveCompatibilityEvent = createPoolCompatibilityHandler(pool, serviceModule, deps);
	function getKnowledgeService(binding: KnowledgeBinding | null = null): Promise<KnowledgeServiceImpl> {
		if (pool.disposed) return Promise.reject(new Error("Knowledge service pool has been disposed"));
		if (pool.closing) return Promise.reject(new Error("Knowledge service pool is closing"));
		// Track acceptance before binding I/O; close must include a request that
		// has not reached worker creation or the per-database transition map yet.
		const operation = acquirePooledService(
			pool,
			binding,
			serviceModule,
			deps,
			(nextBinding) => new BoundKnowledgeService(nextBinding),
		);
		pool.requests.add(operation);
		return operation.finally(() => pool.requests.delete(operation));
	}
	function notifyKnowledgeChange(path: string) {
		return notifyPoolKnowledgeChange(path, deps, getKnowledgeService);
	}
	function closeKnowledgeServices(): Promise<void> {
		return closePoolServices(pool);
	}
	return {
		dispose: () => pool.dispose(),
		KnowledgeService: BoundKnowledgeService,
		getKnowledgeService,
		notifyKnowledgeChange,
		closeKnowledgeServices,
		receiveCompatibilityEvent,
	};
}

/** New owners never exchange service objects through process-wide events. */
export function createKnowledgeServicePool(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeServiceConfig,
	semantic: SemanticSettingsApi,
	reviewPolicy: ReviewModeReader,
	transportFactory: KnowledgeServiceTransportFactory,
) {
	return createKnowledgeServicePoolApi(runtime, config, semantic, reviewPolicy, transportFactory, null);
}
