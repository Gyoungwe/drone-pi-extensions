import type { KnowledgeBinding } from "./config.js";
import type { KnowledgeWorkerLifecycleStage, KnowledgeWorkerMetadata } from "./runtime-host.js";

/** Domain requests never receive a Worker or filesystem/process control methods. */
export interface KnowledgeServiceTransport {
	readonly closed: boolean;
	readonly closing: boolean;
	lifecycle: KnowledgeWorkerLifecycleStage;
	readonly metadata: KnowledgeWorkerMetadata;
	readonly version: string;
	readonly pendingRequestCount: number;
	waitUntilReady(): Promise<{ version: string }>;
	request(operation: string, input?: Record<string, unknown>): Promise<unknown>;
	/** Reject new requests, drain accepted ones and resolve only after resource exit. */
	close(): Promise<void>;
	prepareUnload(): { pendingRequests: number; version: string };
}

export interface KnowledgeServiceTransportFactory {
	metadata(): KnowledgeWorkerMetadata;
	/** Stable identity of the real execution resource, not a guessed filesystem path. */
	resourceKey(binding: KnowledgeBinding): string;
	create(input: { binding: KnowledgeBinding; workerVersion?: string }): KnowledgeServiceTransport;
	/** Resolves once a previous owner of this resource has fully exited (its lease is released). */
	settle?(binding: KnowledgeBinding): Promise<void>;
}
