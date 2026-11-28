import { validateNote } from "./files.js";
import {
	type KnowledgeDeliveryReceipt,
	type KnowledgeReadReceipt,
	type KnowledgeServiceDependencies,
	type KnowledgeServiceHost,
	type KnowledgeTicketState,
	verifyKnowledgeBinding,
} from "./service-types.js";

type FailureRecorder = (code: string, message: string, paths?: string[]) => void;

function extractCitedPaths(text: unknown): string[] {
	return [
		...new Set(
			Array.from(String(text).matchAll(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g), (match) => {
				const path = (match[1] ?? "").trim();
				return path.endsWith(".md") ? path : `${path}.md`;
			}),
		),
	];
}

async function verifyCitedPaths(
	service: KnowledgeServiceHost,
	state: KnowledgeTicketState,
	citedPaths: string[],
	citationLimit: number,
	invalidPaths: Set<string>,
	deliveries: readonly KnowledgeDeliveryReceipt[],
	verifiedSources: KnowledgeReadReceipt[],
	verifiedOutputs: KnowledgeDeliveryReceipt[],
	verifiedPaths: Set<string>,
	recordFailure: FailureRecorder,
): Promise<void> {
	for (const path of citedPaths.slice(0, citationLimit)) {
		if (invalidPaths.has(path)) continue;
		const output = deliveries.find(
			(item) =>
				item.path === path &&
				item.role === "delivery-only" &&
				item.vaultId === service.binding.vaultId &&
				item.bindingRevision === service.binding.revision,
		);
		if (output) {
			const file = await service.request("read", { path, project: state.project, maxChars: 200 });
			if (file.missing || file.hash !== output.hash) {
				recordFailure("delivery-changed", "A generated output changed after it was saved", [path]);
				continue;
			}
			verifiedOutputs.push(output);
			verifiedPaths.add(path);
			continue;
		}
		const receipt = state.reads.get(path);
		if (!receipt) {
			recordFailure("source-unread", `Cited source was not read this turn: ${path}`, [path]);
			continue;
		}
		const latest = await service.request("read", { path, project: state.project, maxChars: 200 });
		if (latest.missing || latest.hash !== receipt.hash) {
			recordFailure("source-changed", "A cited source changed since its actual read", [path]);
			continue;
		}
		verifiedSources.push({ ...receipt });
		verifiedPaths.add(path);
	}
}

async function checkStrictWikiFreshness(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	state: KnowledgeTicketState,
	recordFailure: FailureRecorder,
): Promise<void> {
	if (!state.linkedWiki.length || (await deps.reviewPolicy.readReviewMode()) !== "strict") return;
	let valid = false;
	for (const [path, receipt] of state.readWiki) {
		const latest = await service.request("read", { path, project: state.project, maxChars: 200 });
		if (!latest.missing && latest.hash === receipt.hash) {
			valid = true;
			break;
		}
	}
	if (!valid) recordFailure("wiki-changed", "The Wiki read changed; read and search again");
}

type AnswerSearch = KnowledgeTicketState["answerSearch"];

/** Records invalid, over-budget or missing citations; returns the paths never read back. */
function checkCitationShape(
	citedPaths: string[],
	citationLimit: number,
	searched: AnswerSearch,
	recordFailure: FailureRecorder,
): Set<string> {
	const invalidPaths = new Set<string>();
	for (const path of citedPaths) {
		try {
			validateNote(path);
		} catch {
			invalidPaths.add(path);
			recordFailure("citation-invalid", "Invalid Vault citation", [path]);
		}
	}
	if (citedPaths.length > citationLimit)
		recordFailure("citation-budget", "Limit one checked answer to 12 distinct citations");
	if (searched?.hitCount && !citedPaths.length)
		recordFailure(
			"citation-required",
			"A citation to a read source using [[Vault/relative/path]] is required after search hits",
		);
	return invalidPaths;
}

async function checkIndexAtPublication(
	service: KnowledgeServiceHost,
	searched: AnswerSearch,
	recordFailure: FailureRecorder,
): Promise<void> {
	const latest = await service.request("status", { flushPending: true });
	if (searched && latest.revision !== searched.revision)
		recordFailure("search-stale", "Index revision changed after the search; search again");
	if (latest.coverage !== "ready" || latest.pendingChanges || latest.problems.length)
		recordFailure("coverage-incomplete", "Index coverage is not complete at publication");
}

export async function validateAnswerForService(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	ticket: string,
	cwd: string,
	text: string,
	{ deliveries = [] }: { deliveries?: readonly KnowledgeDeliveryReceipt[] } = {},
) {
	const state = await service.check(ticket, cwd);
	const searched = state.answerSearch;
	// Collect a bounded evidence ledger before reporting advisory failures. One bad
	// citation must not discard later valid reads or generated-output receipts.
	const citationLimit = 12;
	const verifiedSources: KnowledgeReadReceipt[] = [];
	const verifiedOutputs: KnowledgeDeliveryReceipt[] = [];
	const citedPaths = extractCitedPaths(text);
	const verifiedPaths = new Set<string>();
	const snapshot = () => ({
		vaultId: service.binding.vaultId,
		bindingRevision: service.binding.revision,
		queryHash: state.queryHash,
		...(searched ? { searchQuery: searched.query, indexRevision: searched.revision } : {}),
		sources: [...verifiedSources],
		deliveries: [...verifiedOutputs],
		citationCount: citedPaths.length,
		citationLimit,
		unverifiedCitationCount: citedPaths.length - verifiedPaths.size,
		unverifiedCitations: citedPaths.filter((path) => !verifiedPaths.has(path)),
		scientificallyVerified: false,
	});
	let firstFailure: (Error & { code?: string; paths?: string[] }) | undefined;
	const recordFailure: FailureRecorder = (code, message, paths = []) => {
		firstFailure ??= Object.assign(new Error(message), { code, paths });
	};
	if (!searched)
		recordFailure("search-required", "Complete a real evidence search this turn before answering");
	else if (!searched.complete)
		recordFailure("coverage-incomplete", "The last search did not have complete index coverage");
	await checkStrictWikiFreshness(service, deps, state, recordFailure);
	const invalidPaths = checkCitationShape(citedPaths, citationLimit, searched, recordFailure);
	await verifyCitedPaths(
		service,
		state,
		citedPaths,
		citationLimit,
		invalidPaths,
		deliveries,
		verifiedSources,
		verifiedOutputs,
		verifiedPaths,
		recordFailure,
	);
	if (searched?.hitCount && !verifiedSources.length)
		recordFailure(
			"citation-required",
			"Generated output links are not scientific evidence; cite a source read this turn",
		);
	if (deps.runtime.requiresPaperEvidence(state.query) && !deps.runtime.hasPaperCitation(verifiedSources))
		recordFailure(
			"paper-citation-required",
			"This research request needs specific original-paper evidence; Wiki and generated reports alone are insufficient",
		);
	await checkIndexAtPublication(service, searched, recordFailure);
	await verifyKnowledgeBinding(deps.config, service.binding);
	if (firstFailure) throw Object.assign(firstFailure, { verified: snapshot() });
	return {
		status: searched?.hitCount ? "ready" : "no-hits",
		...snapshot(),
	};
}
