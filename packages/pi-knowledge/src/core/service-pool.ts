import { relative, sep } from "node:path";
import type { KnowledgeBinding } from "./config.js";
import { validateNote } from "./files.js";
import type { KnowledgeWorkerMetadata } from "./runtime-host.js";
import {
	diagnosticText,
	type KnowledgePooledService,
	type KnowledgeServiceDependencies,
	type KnowledgeServicePoolRecord,
} from "./service-types.js";

// The desktop host can load the .pi extension through a second ESM loader.  A
// versioned request/response event shares the service object across those
// module copies without reintroducing a Symbol-keyed global singleton.
export const SERVICE_EVENT = "drone:knowledge-service/v1";

export interface CompatibilityEventPayload {
	origin?: unknown;
	key?: unknown;
	action?: unknown;
	service?: KnowledgePooledService;
}

export function createPoolCompatibilityHandler(
	pool: KnowledgeServicePoolRecord,
	serviceModule: object,
	deps: KnowledgeServiceDependencies,
) {
	return function receiveCompatibilityEvent(payload: CompatibilityEventPayload | null | undefined): void {
		if (!payload || payload.origin === serviceModule || typeof payload.key !== "string") return;
		if ((payload.action === "register" || payload.action === "response") && payload.service) {
			pool.set(payload.key, payload.service);
			return;
		}
		if (payload.action === "request") {
			const service = pool.get(payload.key);
			if (service && !service.closed)
				deps.emitLegacyPeerEvent?.(SERVICE_EVENT, {
					action: "response",
					key: payload.key,
					service,
					origin: serviceModule,
				});
		}
	};
}

async function evictIdlePoolServices(pool: KnowledgeServicePoolRecord, activeKey: string): Promise<void> {
	// Old in-flight writers keep their pinned Vault; never redirect them into a newly bound Vault.
	const idle = [...pool].filter(([other, value]) => other !== activeKey && value.pendingRequestCount === 0);
	while (pool.size > 3 && idle.length) {
		const next = idle.shift();
		if (!next) break;
		const [other, value] = next;
		pool.delete(other);
		await value.close();
	}
}

async function transitionPooledService<T extends KnowledgePooledService>(
	pool: KnowledgeServicePoolRecord,
	key: string,
	binding: KnowledgeBinding,
	serviceModule: object,
	deps: KnowledgeServiceDependencies,
	createService: (binding: KnowledgeBinding) => T,
): Promise<T> {
	let service = pool.get(key) as T | undefined;
	if (!service || service.closed) {
		deps.emitLegacyPeerEvent?.(SERVICE_EVENT, { action: "request", key, origin: serviceModule });
		service = pool.get(key) as T | undefined;
	}
	// A rebound Vault reuses the same database. Worker startup performs SQLite
	// writes, so the old worker must exit before a replacement can be created.
	let candidate: T | undefined;
	let selectedMetadata: KnowledgeWorkerMetadata | undefined;
	try {
		selectedMetadata = deps.transportFactory.metadata();
		const hostVersion = selectedMetadata.version;
		const needsReplacement =
			!service ||
			service.closed ||
			service.closing ||
			service.binding?.revision !== binding.revision ||
			(hostVersion !== "unknown" &&
				service.workerVersion !== "unknown" &&
				service.workerVersion !== hostVersion);
		if (!needsReplacement && service) return service;
		if (service) {
			await service.drain();
			pool.delete(key);
		}
		// Another in-process owner may still be closing this worker; its lease frees on exit.
		await deps.transportFactory.settle?.(binding);
		candidate = createService(binding);
		await candidate.healthCheck();
		candidate.lifecycle = "enabled";
		deps.runtime.emitKnowledgeWorkerLifecycle("enabled", {
			version: candidate.workerVersion,
			previousVersion: service?.workerVersion,
			source: candidate.workerMetadata.source,
			integrity: candidate.workerMetadata.integrity,
		});
		pool.set(key, candidate);
		deps.emitLegacyPeerEvent?.(SERVICE_EVENT, {
			action: "register",
			key,
			service: candidate,
			origin: serviceModule,
		});
		if (service) {
			deps.runtime.emitKnowledgeWorkerLifecycle("reloaded", {
				version: candidate.workerVersion,
				previousVersion: service.workerVersion,
				source: candidate.workerMetadata.source,
				integrity: candidate.workerMetadata.integrity,
			});
		}
		await evictIdlePoolServices(pool, key);
		return candidate;
	} catch (error) {
		if (candidate) await candidate.close();
		const preserved = Boolean(service && !service.closed && !service.closing);
		deps.runtime.emitKnowledgeWorkerLifecycle(preserved ? "rolled_back" : "disabled", {
			version:
				preserved && service
					? service.workerVersion
					: candidate?.workerVersion || selectedMetadata?.version || "unknown",
			previousVersion: service?.workerVersion,
			source: candidate?.workerMetadata?.source,
			integrity: candidate?.workerMetadata?.integrity,
			reason: diagnosticText(error).slice(0, 400),
		});
		// Verification can preserve the old worker. Once it has drained, report
		// disabled rather than pretending a failed startup restored that writer.
		throw error;
	}
}

export async function acquirePooledService<T extends KnowledgePooledService>(
	pool: KnowledgeServicePoolRecord,
	binding: KnowledgeBinding | null,
	serviceModule: object,
	deps: KnowledgeServiceDependencies,
	createService: (binding: KnowledgeBinding) => T,
): Promise<T> {
	const resolvedBinding = binding || (await deps.config.readKnowledgeBinding());
	if (!resolvedBinding) throw new Error("No application knowledge Vault is bound");
	// One worker per index database: two workers on the same SQLite file race on FTS rowids.
	const key = deps.transportFactory.resourceKey(resolvedBinding);
	const transitions = pool.transitions || new Map();
	pool.transitions = transitions;
	const existing = transitions.get(key) as Promise<T> | undefined;
	const transition =
		existing || transitionPooledService(pool, key, resolvedBinding, serviceModule, deps, createService);
	transitions.set(key, transition);
	try {
		return await transition;
	} finally {
		if (transitions.get(key) === transition) transitions.delete(key);
	}
}

export async function notifyPoolKnowledgeChange<T extends KnowledgePooledService>(
	path: string,
	deps: KnowledgeServiceDependencies,
	getService: (binding?: KnowledgeBinding | null) => Promise<T>,
) {
	const binding = await deps.config.readKnowledgeBinding();
	if (!binding) return { indexed: false, reason: "legacy-mode" };
	const note = relative(binding.vault, path).split(sep).join("/");
	try {
		validateNote(note);
		const service = await getService(binding);
		const status = await service.request("changed", { paths: [note] });
		return { indexed: true, revision: status.revision, maintenance: "queued" };
	} catch (error) {
		return {
			indexed: false,
			saved: true,
			error: typeof error === "object" && error !== null && "message" in error ? error.message : undefined,
			maintenance: "reconcile-required",
		};
	}
}

export function closePoolServices(pool: KnowledgeServicePoolRecord): Promise<void> {
	if (pool.closing) return pool.closing;
	const operation = (async () => {
		const pending = await Promise.allSettled([...pool.requests]);
		const entries = [...pool.entries()];
		const closed = await Promise.allSettled(entries.map(([, service]) => service.close()));
		for (let index = 0; index < entries.length; index++) {
			const [key, service] = entries[index];
			if (closed[index].status === "fulfilled" && pool.get(key) === service) pool.delete(key);
		}
		const failures = [...pending, ...closed].filter(
			(result): result is PromiseRejectedResult => result.status === "rejected",
		);
		if (failures.length)
			throw new AggregateError(
				failures.map((result) => result.reason),
				"Knowledge service pool disposal failed",
			);
	})();
	const closing = operation.finally(() => {
		if (pool.closing === closing) pool.closing = null;
	});
	pool.closing = closing;
	return closing;
}
