import { createHash } from "node:crypto";
import { relative, resolve, sep } from "node:path";
import { validateNote } from "./files.js";
import { embedTexts } from "./semantic-provider.js";
import type { SemanticConfig, SemanticSettings } from "./semantic-settings.js";
import {
	assertCurrentBinding,
	canReadInProject,
	type KnowledgeDeliveryReceipt,
	type KnowledgeReadReceipt,
	type KnowledgeServiceDependencies,
	type KnowledgeServiceHost,
	verifyKnowledgeBinding,
} from "./service-types.js";

export async function semanticStatusForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	{ project = null }: { project?: string | null } = {},
) {
	await verifyKnowledgeBinding(deps.config, service.binding);
	const settings = await deps.semantic.readSemanticSettings(service.binding.vaultId);
	const index = await service.request("status", {
		fingerprint: settings.enabled ? fingerprintFor(settings) : null,
		project,
	});
	const activeSemantic = settings.enabled
		? (index.semanticScoped ?? { vectors: 0, paths: 0, coverage: "unconfigured" })
		: { ...index.semantic, coverage: "disabled" };
	return {
		settings,
		index: {
			...index,
			semanticAll: index.semantic,
			semantic: activeSemantic,
		},
	};
}

export async function testSemanticProviderForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	input: Partial<SemanticConfig>,
	expectedBindingRevision: number,
	options: { signal?: AbortSignal } = {},
) {
	await assertCurrentBinding(deps.config, service.binding);
	if (expectedBindingRevision !== service.binding.revision)
		throw new Error("Semantic provider binding revision is stale");
	const result = await embedTexts(input, ["drone semantic provider test"], {
		...options,
		role: "query",
		localEmbedder: service.localEmbedder ?? deps.runtime.resolveLocalEmbedder(),
	});
	await assertCurrentBinding(deps.config, service.binding);
	return { ok: true, provider: result.provider, model: result.model, dimension: result.dimension };
}

export async function getSemanticSettingsForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
): Promise<SemanticSettings> {
	await verifyKnowledgeBinding(deps.config, service.binding);
	return deps.semantic.readSemanticSettings(service.binding.vaultId);
}

export async function rebuildSemanticIndexForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	{
		limit = 8,
		project = null,
		signal,
	}: { limit?: number; project?: string | null; signal?: AbortSignal } = {},
) {
	await assertCurrentBinding(deps.config, service.binding);
	const settings = await deps.semantic.readSemanticSettings(service.binding.vaultId);
	if (!settings.enabled) return { enabled: false, status: await service.request("status") };
	const fingerprint = fingerprintFor(settings);
	const dimension = settings.dimension ?? (settings.provider === "local" ? 384 : 0);
	const syncState = (
		action: "sync" | "mark",
		state?: "rebuilding" | "ready" | "error",
		dim = dimension,
		error?: string,
	) =>
		service
			.request("semanticState", {
				action,
				state,
				fingerprint,
				provider: settings.provider,
				model: settings.model,
				dimension: dim,
				...(error ? { error } : {}),
			})
			.catch(() => undefined);
	await syncState("sync");
	const batch = await service.request("semanticBatch", {
		fingerprint,
		project,
		limit,
		chunkChars: settings.chunkChars,
	});
	if (!batch.items.length) {
		await syncState("mark", "ready");
		return { enabled: true, processed: 0, partial: batch.partial, status: await service.request("status") };
	}
	await syncState("mark", "rebuilding");
	let embedded: Awaited<ReturnType<typeof embedTexts>>;
	try {
		embedded = await embedTexts(
			providerConfig(settings),
			batch.items.map((item) => item.text),
			{
				signal,
				role: "passage",
				localEmbedder: service.localEmbedder ?? deps.runtime.resolveLocalEmbedder(),
			},
		);
	} catch (error) {
		const msg = error instanceof Error ? error.message : String(error);
		await syncState("mark", "error", dimension, msg.slice(0, 500));
		throw error;
	}
	await assertCurrentBinding(deps.config, service.binding);
	const latest = await deps.semantic.readSemanticSettings(service.binding.vaultId);
	if (!latest.enabled || fingerprintFor(latest) !== fingerprint)
		throw new Error("Semantic settings changed during indexing");
	await service.request("semanticStore", {
		fingerprint,
		items: batch.items.map((item, index) => ({ ...item, vector: embedded.vectors[index] })),
	});
	if (!batch.partial) await syncState("mark", "ready", embedded.dimension);
	return {
		enabled: true,
		processed: batch.items.length,
		partial: batch.partial,
		dimension: embedded.dimension,
		status: await service.request("status"),
	};
}

export async function evidenceReceiptsForService(
	service: KnowledgeServiceHost,
	ticket: string,
	cwd: string,
	paths: string[],
) {
	const state = await service.check(ticket, cwd);
	if (!Array.isArray(paths) || !paths.length || paths.length > 12 || new Set(paths).size !== paths.length) {
		throw new Error("Supply 1–12 distinct source paths that were actually read this turn");
	}
	const sources: KnowledgeReadReceipt[] = [];
	for (const path of paths) {
		validateNote(path);
		if (path.startsWith("Library/Explainers/"))
			throw new Error(`Explainer is presentation-only and cannot be used as evidence: ${path}`);
		const receipt = state.reads.get(path);
		if (!receipt)
			throw new Error(
				`Source was not read this turn: ${path} (for project workspace files outside the Vault, pass workspace_sources instead of source_paths)`,
			);
		const latest = await service.request("read", { path, project: state.project, maxChars: 200 });
		if (latest.missing || latest.hash !== receipt.hash)
			throw new Error(`Source changed; read its new version: ${path}`);
		sources.push({ ...receipt });
	}
	return { project: state.project, sources };
}

export async function currentReadEvidenceForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	ticket: string,
	cwd: string,
	{ limit = 12 }: { limit?: number } = {},
) {
	// A later search or read can legitimately refresh the navigation snapshot
	// while the host is materializing a completed summary. Evidence receipts
	// belong to this ticket, so revalidating the fixed navigation here creates a
	// race without adding source integrity: each receipt is still checked against
	// the current note hash below.
	await verifyKnowledgeBinding(deps.config, service.binding);
	const state = service.tickets.get(ticket);
	if (!state || state.cwd !== resolve(cwd) || Date.now() - state.createdAt > 60 * 60 * 1000)
		throw new Error("Read current navigation with research_prepare_knowledge first");
	const cap = Math.max(1, Math.min(12, Number(limit) || 12));
	const sources: KnowledgeReadReceipt[] = [];
	for (const [path, receipt] of [...state.reads].reverse()) {
		if (
			/(?:^|\/)(?:Explainers|Runs)\//i.test(path) ||
			/(?:^|\/)Wiki\//.test(path) ||
			/(?:^|\/)(?:Home|Index|Context)\.md$/.test(path)
		)
			continue;
		const latest = await service.request("read", { path, project: state.project, maxChars: 200 });
		if (latest.missing || latest.hash !== receipt.hash) continue;
		sources.push({ ...receipt });
		if (sources.length >= cap) break;
	}
	return { project: state.project, sources };
}

/** A delivery receipt confirms a generated link, not that its text is evidence. Host-only API. */
export async function deliveryReceiptForService(
	service: KnowledgeServiceHost,
	ticket: string,
	cwd: string,
	absolutePath: string,
): Promise<KnowledgeDeliveryReceipt> {
	const state = await service.check(ticket, cwd);
	const path = relative(service.binding.vault, resolve(absolutePath)).split(sep).join("/");
	validateNote(path);
	if (
		!canReadInProject(path, state.project) ||
		!(path.startsWith("Library/Explainers/") || path.startsWith(`Projects/${state.project}/Runs/`))
	)
		throw new Error("Not an allowed presentation/run delivery");
	const file = await service.request("read", { path, project: state.project, maxChars: 200 });
	if (file.missing || !file.hash) throw new Error("Delivered note is unavailable");
	return {
		path,
		hash: file.hash,
		vaultId: service.binding.vaultId,
		bindingRevision: service.binding.revision,
		role: "delivery-only",
	};
}

export function providerConfig(settings: SemanticSettings): SemanticConfig {
	return {
		enabled: settings.enabled,
		provider: settings.provider,
		baseUrl: settings.baseUrl,
		model: settings.model,
		credentialEnv: settings.credentialEnv,
		remoteConsent: settings.remoteConsent,
		...(settings.dimension !== undefined ? { dimension: settings.dimension } : {}),
		timeoutMs: settings.timeoutMs,
		chunkChars: settings.chunkChars,
		minSimilarity: settings.minSimilarity,
	};
}

export function fingerprintFor(settings: SemanticSettings): string {
	const hasDim = settings.provider === "local" || settings.dimension !== undefined;
	const raw = hasDim
		? `${settings.provider}\0${settings.baseUrl}\0${settings.model}\0${settings.dimension ?? 384}\0${settings.chunkChars || 1200}`
		: `${settings.provider}\0${settings.baseUrl}\0${settings.model}\0${settings.chunkChars || 1200}`;
	return createHash("sha256").update(raw).digest("hex");
}

export function awaitSemanticDeadline<T>(operation: Promise<T> | T, controller: AbortController): Promise<T> {
	const settled = Promise.resolve(operation);
	void settled.catch(() => undefined);
	if (controller.signal.aborted) return Promise.reject(new Error("semantic candidate provider timed out"));
	let onAbort: (() => void) | undefined;
	const aborted = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(new Error("semantic candidate provider timed out"));
		controller.signal.addEventListener("abort", onAbort, { once: true });
	});
	return Promise.race([settled, aborted]).finally(() => {
		if (onAbort) controller.signal.removeEventListener("abort", onAbort);
	});
}
