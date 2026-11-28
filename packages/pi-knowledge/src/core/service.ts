// @ts-nocheck -- The public KnowledgeService surface stays as untyped as 0.3.x (callers and
// read-tools mocks rely on loose worker payloads); typed logic lives in service-*.ts (T633).
import { createHash } from "node:crypto";
import type { KnowledgeBinding } from "./config.js";
import * as compatibilityConfig from "./config.js";
import * as compatibilityReviewPolicy from "./review-policy.js";
import {
	compatibilityKnowledgeRuntimeHost,
	type KnowledgeRuntimeHost,
	type KnowledgeWorkerLifecycleStage,
	type ProcessEventEmitter,
} from "./runtime-host.js";
import { embedTexts, validateSemanticConfig } from "./semantic-provider.js";
import type { SemanticSettingsApi } from "./semantic-settings.js";
import * as compatibilitySemanticSettings from "./semantic-settings.js";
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
import type { KnowledgeServiceTransportFactory } from "./service-transport.js";
import type {
	KnowledgeCheckedTicket,
	KnowledgeDeliveryReceipt,
	KnowledgePooledService,
	KnowledgeSearchOptions,
	KnowledgeSemanticCandidateProvider,
	KnowledgeServiceConfig,
	KnowledgeServiceDependencies,
	KnowledgeServiceOptions,
	KnowledgeServicePoolRecord,
	KnowledgeTicketState,
} from "./service-types.js";
import { assertCurrentBinding } from "./service-types.js";
import * as compatibilityUi from "./ui-state.js";
import { createKnowledgeWorkerTransportFactory } from "./worker-transport.js";

export type { KnowledgeServiceConfig } from "./service-types.js";

class KnowledgeServiceImpl {
	readonly binding: KnowledgeBinding;
	readonly semanticCandidateProvider: KnowledgeSemanticCandidateProvider | null;
	readonly tickets = new Map<string, KnowledgeTicketState>();
	// The owner bundle and worker transport stay untyped here: worker payloads cross this
	// public boundary as loosely as before T633, and service-*.ts narrows them.
	readonly deps;
	readonly transport;
	closePromise: Promise<void> | null = null;

	constructor(binding: KnowledgeBinding, options: KnowledgeServiceOptions = {}, deps?) {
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
	request(op, args = {}) {
		return this.transport.request(op, args);
	}
	prepare(input: { cwd: string; project?: string | null; query?: string }) {
		return prepareKnowledgeTurn(this, this.deps, input);
	}
	async check(ticket: string, cwd: string): Promise<KnowledgeCheckedTicket> {
		const state: KnowledgeTicketState = await checkKnowledgeTicket(this, this.deps, ticket, cwd);
		return state as KnowledgeCheckedTicket;
	}
	async read(ticket, cwd, { path, startLine = 1, maxChars = 5000, expectedHash = null }) {
		const state = await this.check(ticket, cwd);
		const page = await this.request("read", {
			path,
			project: state.project,
			startLine,
			maxChars: Math.max(200, Math.min(8000, Number(maxChars) || 5000)),
		});
		if (expectedHash && page.hash !== expectedHash)
			throw new Error("source-version-changed: recovery did not create a new read receipt");
		// Only returned, non-empty content earns a receipt; title hits and empty ranges do not.
		if (!page.missing && page.text?.trim() && page.endLine >= page.startLine) {
			const receipt = {
				path,
				paperDois: [
					...new Set([
						...(page.text.match(/10\.\d{4,9}\/[^\s<>"\]]+/gi) || []),
						...(state.reads.get(path)?.hash === page.hash ? state.reads.get(path).paperDois || [] : []),
					]),
				],
				hash: page.hash,
				startLine: page.startLine,
				endLine: page.endLine,
				excerptHash: createHash("sha256").update(page.text).digest("hex"),
			};
			state.reads.delete(path);
			state.reads.set(path, receipt);
			while (state.reads.size > 128) state.reads.delete(state.reads.keys().next().value);
			if (state.linkedWiki.includes(path)) state.readWiki.set(path, receipt);
		}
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
	search(ticket: string, cwd: string, options: KnowledgeSearchOptions = {}) {
		return searchKnowledgeNotes(this, this.deps, ticket, cwd, options);
	}
	semanticStatus(options: { project?: string | null } = {}) {
		return semanticStatusForService(this, this.deps, options);
	}
	getSemanticSettings() {
		return getSemanticSettingsForService(this, this.deps);
	}
	async saveSemanticSettings(input, expectedBindingRevision, expectedSettingsRevision) {
		const { runtime, config, semantic } = this.deps;
		return runtime.runRuntimeExclusive("semantic-lock", this.binding.vaultId, async () => {
			await assertCurrentBinding(config, this.binding);
			if (expectedBindingRevision !== this.binding.revision)
				throw new Error("Semantic settings binding revision is stale");
			validateSemanticConfig(input);
			const value = await semantic.saveSemanticSettings(
				this.binding.vaultId,
				input,
				expectedSettingsRevision,
			);
			await assertCurrentBinding(config, this.binding);
			return { ...value, credentialEnv: value.credentialEnv };
		});
	}
	async testSemanticProvider(input, expectedBindingRevision, options = {}) {
		await assertCurrentBinding(this.deps.config, this.binding);
		if (expectedBindingRevision !== this.binding.revision)
			throw new Error("Semantic provider binding revision is stale");
		const config = validateSemanticConfig(input);
		const result = await embedTexts(config, ["drone semantic provider test"], options);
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
				.catch((error) => {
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

export interface KnowledgeServiceConstructor {
	new (binding: KnowledgeBinding, options?: KnowledgeServiceOptions | string): KnowledgeServiceImpl;
}

/** A pool and all worker callbacks belong to one explicitly supplied owner. */
function createKnowledgeServicePoolApi(
	runtime: KnowledgeRuntimeHost,
	config: KnowledgeServiceConfig,
	semantic: SemanticSettingsApi,
	reviewPolicy: Pick<typeof compatibilityReviewPolicy, "readReviewMode">,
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
	const BoundKnowledgeService: KnowledgeServiceConstructor = new Proxy(KnowledgeServiceImpl, {
		construct(target, args, newTarget) {
			return Reflect.construct(target, [args[0], args[1], deps], newTarget);
		},
	});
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
	reviewPolicy: Pick<typeof compatibilityReviewPolicy, "readReviewMode">,
	transportFactory: KnowledgeServiceTransportFactory,
) {
	return createKnowledgeServicePoolApi(runtime, config, semantic, reviewPolicy, transportFactory, null);
}

// pi-knowledge 0.2 compatibility only. Delete when native/Desktop composition
// shares one explicit 0.3 owner and no host consumer imports these facades.
const compatibilityKnowledgeServices = createKnowledgeServicePoolApi(
	compatibilityKnowledgeRuntimeHost,
	compatibilityConfig,
	compatibilitySemanticSettings,
	compatibilityReviewPolicy,
	// Remove with the 0.2 compatibility facade after complete owner disposal is wired.
	createKnowledgeWorkerTransportFactory(
		compatibilityKnowledgeRuntimeHost,
		compatibilityConfig,
		compatibilityUi.invalidateKnowledgeUi,
		null,
	),
	compatibilityKnowledgeRuntimeHost.emitProcessEvent,
);
process.on(SERVICE_EVENT, compatibilityKnowledgeServices.receiveCompatibilityEvent);
export const { KnowledgeService, getKnowledgeService, notifyKnowledgeChange, closeKnowledgeServices } =
	compatibilityKnowledgeServices;
export type KnowledgeService = KnowledgeServiceImpl;
