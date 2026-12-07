import { join } from "node:path";
import { delegatingWikiPorts, type WriterSlot } from "../extension/write-ports.js";
import { createKnowledgeTidy } from "../tidy/tidy-service.js";
import { readAnswerMetrics } from "./answer-metrics.js";
import type { KnowledgeConfigApi } from "./config.js";
import { createKnowledgeOwnerLifecycle } from "./owner-lifecycle.js";
import type { KnowledgeRuntimeHost } from "./runtime-host.js";
import { createSemanticSettingsApi } from "./semantic-settings.js";
import { createKnowledgeServicePool } from "./service.js";
import { createSharedKnowledgeWorkerTransportFactory } from "./shared-worker-pool.js";
import type {
	ArchivedExplainer,
	ExplainerAnswer,
	ExplainerInput,
	ExplainerTurn,
} from "./specialist-delivery.js";
import { createKnowledgeSpecialistHost } from "./specialist-host.js";
import type { SpecialistFailure, SpecialistSkip } from "./specialist-run-support.js";
import { createKnowledgeSpecialistTools } from "./specialists.js";
import { createTopicMemoryApi } from "./topic-memory.js";
import { localTopicMemoryStorage } from "./topic-memory-store.js";
import { createKnowledgeUi } from "./ui-state.js";
import { createKnowledgeWikiReview } from "./wiki-review.js";
import { createLocalWikiReviewReader } from "./wiki-review-read.js";
import { createKnowledgeWorkerTransportFactory } from "./worker-transport.js";
import {
	acquireKnowledgeWriterLease,
	type KnowledgeWriterLease,
	type KnowledgeWriterLeaseInput,
} from "./writer-lease.js";
import { createKnowledgeWriterLeaseGroup } from "./writer-lease-group.js";

/** Test and embedding hook: wraps tool registration (tests use it to stub one tool's execute). */
export interface KnowledgeExtensionHost {
	readonly registerTool?: (pi: unknown, definition: unknown) => void;
}

function requireDirectory(config: Pick<KnowledgeConfigApi, "knowledgeDirectory">): string {
	const directory = config.knowledgeDirectory();
	if (!directory) throw new Error("No pi-knowledge data directory");
	return directory;
}

/** The explainer archive writes, so it forwards to the attached writer with every overload intact. */
function forwardExplainer(writer: WriterSlot) {
	function save(
		c: ExplainerTurn,
		ctx: { cwd: string },
		input: ExplainerInput<ExplainerAnswer>,
	): Promise<ArchivedExplainer>;
	function save<A extends SpecialistSkip | SpecialistFailure>(
		c: ExplainerTurn,
		ctx: { cwd: string },
		input: ExplainerInput<A | ExplainerAnswer>,
	): Promise<ArchivedExplainer | A>;
	function save(
		c: ExplainerTurn,
		ctx: { cwd: string },
		input: ExplainerInput<SpecialistSkip | SpecialistFailure | ExplainerAnswer>,
	) {
		return writer.require().saveSpecialistExplainer(c, ctx, input);
	}
	return save;
}

/** Review, topic memory and explainer stores: local reads, writes through the attached writer. */
function createRuntimeStores(
	config: KnowledgeConfigApi,
	host: KnowledgeRuntimeHost,
	writer: WriterSlot,
	ui: ReturnType<typeof createKnowledgeUi>,
) {
	const ports = delegatingWikiPorts(createLocalWikiReviewReader(config), writer);
	const wiki = createKnowledgeWikiReview(host, config, ui, ports);
	const readTopics = localTopicMemoryStorage(config.knowledgeDirectory(), null);
	const topics = createTopicMemoryApi(host, (binding, project) =>
		(writer.current()?.topicStorage ?? readTopics)(binding, project),
	);
	const delivery = { saveSpecialistExplainer: forwardExplainer(writer) };
	return { wiki, topics, delivery, reviewState: ports.state };
}

function createRuntimeTransport(
	config: KnowledgeConfigApi,
	host: KnowledgeRuntimeHost,
	invalidateKnowledgeUi: () => void,
	acquireWriterLease?: (input: KnowledgeWriterLeaseInput) => KnowledgeWriterLease,
) {
	if (acquireWriterLease) {
		const writerReservations = createKnowledgeWriterLeaseGroup(acquireWriterLease);
		return {
			writerReservations,
			transportFactory: createKnowledgeWorkerTransportFactory(
				host,
				config,
				invalidateKnowledgeUi,
				writerReservations.acquireWorker,
			),
		};
	}
	return {
		writerReservations: null,
		transportFactory: createSharedKnowledgeWorkerTransportFactory(
			host,
			config,
			invalidateKnowledgeUi,
			(input) =>
				acquireKnowledgeWriterLease(
					input,
					join(requireDirectory(config), "leases"),
					requireDirectory(config),
				),
		),
	};
}

/**
 * The read-only entry's resources. Reads are local; every write goes through `writer`, which the
 * full entry attaches. Publication identities live in session adapters.
 */
export function createKnowledgeRuntime(
	config: KnowledgeConfigApi,
	host: KnowledgeRuntimeHost,
	writer: WriterSlot,
	extensionHost: KnowledgeExtensionHost = {},
	acquireWriterLease?: (input: KnowledgeWriterLeaseInput) => KnowledgeWriterLease,
) {
	const directory = config.knowledgeDirectory();
	// Answer counts persist only while the full entry's writer is attached; bot sessions do not count.
	const ui = createKnowledgeUi(host, config, {
		read: async () => (directory ? readAnswerMetrics(directory) : null),
		write: async (value, version) => writer.current()?.writeAnswerMetrics(value, version),
	});
	const semantic = createSemanticSettingsApi(() => config.settings().semantic);
	const { writerReservations, transportFactory } = createRuntimeTransport(
		config,
		host,
		ui.invalidateKnowledgeUi,
		acquireWriterLease,
	);
	const services = createKnowledgeServicePool(host, config, semantic, transportFactory);
	const specialists = createKnowledgeSpecialistHost(host, config, ui);
	const specialistTools = createKnowledgeSpecialistTools(host, config, specialists, ui);
	const { wiki, topics, delivery, reviewState } = createRuntimeStores(config, host, writer, ui);
	const lifecycle = createKnowledgeOwnerLifecycle({
		beforeDrain: () => specialists.dispose(),
		async dispose() {
			const serviceResults = await Promise.allSettled([services.dispose()]);
			const reservationResults = writerReservations
				? await Promise.allSettled([Promise.resolve().then(() => writerReservations.dispose())])
				: [];
			ui.dispose();
			const failures = [...serviceResults, ...reservationResults].filter(
				(result): result is PromiseRejectedResult => result.status === "rejected",
			);
			if (failures.length)
				throw new AggregateError(
					failures.map((result) => result.reason),
					"Knowledge resources could not be disposed",
				);
		},
	});
	const owner = {
		config,
		host,
		extensionHost,
		ui,
		semantic,
		services,
		specialists,
		specialistTools,
		wiki,
		topics,
		delivery,
		writer,
		...lifecycle,
	};
	const tidy = createKnowledgeTidy(
		owner,
		reviewState,
		(binding, withMoves) => writer.require().tidyVault(binding.vault, withMoves),
		{
			apply: (plan, options) => writer.require().modeBApply(plan, options),
			undo: (batchId, store, now) => writer.require().modeBUndo(batchId, store, now),
		},
	);
	return { ...owner, tidy };
}

export type KnowledgeRuntime = ReturnType<typeof createKnowledgeRuntime>;
