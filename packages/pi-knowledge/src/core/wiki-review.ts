import type { KnowledgeConfigApi } from "./config.js";
import type { KnowledgeRuntimeHost } from "./runtime-host.js";
import type { createKnowledgeUi } from "./ui-state.js";
import * as wikiPolicy from "./wiki-policy.js";
import * as drafts from "./wiki-review-draft.js";
import type { WikiReviewPorts } from "./wiki-review-ports.js";
import { createWikiReviewReader } from "./wiki-review-reader.js";
import {
	assertAutoApplyAllowed,
	type BoundService,
	checkReviewAuthority,
	errorCode,
	errorMessage,
	finalizeAppliedProposal,
	type IndexedService,
	requireTicketProject,
	resolveProposalTier,
	type StagingService,
	verifyProposalSources,
	type WikiHistoryItem,
	type WikiMergeInput,
	type WikiReviewAuthority,
	type WikiStageInput,
	writeWithK2Snapshot,
} from "./wiki-review-support.js";
import { type KnowledgeProposalTier, normalizeBatchId } from "./wiki-tier.js";
import { collectWorkspaceSourceReceipts } from "./wiki-workspace-sources.js";

export function createKnowledgeWikiReview(
	runtime: Pick<KnowledgeRuntimeHost, "runRuntimeExclusive">,
	config: Pick<KnowledgeConfigApi, "withKnowledgeBinding" | "settings">,
	ui: Pick<ReturnType<typeof createKnowledgeUi>, "invalidateKnowledgeUi">,
	io: WikiReviewPorts,
) {
	const { runRuntimeExclusive } = runtime;
	const { withKnowledgeBinding } = config;
	const readReviewMode = () => config.settings().reviewMode;
	const { invalidateKnowledgeUi } = ui;
	const AUTOMATIC_AUTHORITY = Symbol("host-automatic-wiki");
	const exclusive = <T>(key: string, operation: () => Promise<T>) =>
		runRuntimeExclusive("wiki-review", key, operation);
	const rootFor = (service: BoundService) => `${service.binding.vaultId}/wiki-review`;
	async function atomicJson(path: string, value: unknown) {
		const current = await io.state.read(path);
		await io.state.write(path, value, current?.version ?? null);
	}
	const currentNote = (service: BoundService, path: string) => io.files.read(service.binding, path);
	const reader = createWikiReviewReader(
		{
			read: async (path: string) => (await io.state.read(path))?.value,
			list: (path: string) => io.state.list(path),
		},
		currentNote,
	);
	const loadProposal = reader.loadProposal;
	async function stageWikiProposal(
		service: StagingService,
		ticket: string,
		cwd: string,
		input: WikiStageInput,
	) {
		const { vaultPaths, workspacePaths } = drafts.validateProposalSourceInputs(
			input.source_paths,
			input.workspace_sources,
		);
		return withKnowledgeBinding(service.binding, async () => {
			if (service.binding.depositMode === "run-only")
				throw new Error("Wiki proposals are disabled by run-only mode");
			const receipt = vaultPaths.length
				? await service.evidenceReceipts(ticket, cwd, vaultPaths)
				: { project: (await service.check(ticket, cwd)).project, sources: [] };
			const project = receipt.project;
			requireTicketProject(project);
			const workspaceSources = workspacePaths.length
				? collectWorkspaceSourceReceipts(cwd, workspacePaths)
				: [];
			const sources: drafts.DraftSource[] = [...receipt.sources, ...workspaceSources];
			const path = wikiPolicy.targetWikiPath(input.path, project);
			const draft = drafts.readWikiDraft(input, sources, path);
			const original = await currentNote(service, path);
			if (original) await service.evidenceReceipts(ticket, cwd, [path]);
			const proposal = drafts.buildWikiDraft(service.binding, project, path, draft, original, sources, {
				reviewMode: readReviewMode(),
				batchId: normalizeBatchId(input.batchId),
				multiFile: input.multiFile === true,
			});
			if (Buffer.byteLength(JSON.stringify(proposal, null, 2)) + 1 > 256 * 1024)
				throw new Error("Wiki proposal exceeds the bounded review storage size");
			const root = rootFor(service);
			await exclusive(root, async () => {
				const directory = `${root}/pending`;
				let names: string[];
				try {
					names = await io.state.list(directory);
				} catch (error) {
					if (errorCode(error) !== "ENOENT") throw error;
					names = [];
				}
				if (names.filter((name) => name.endsWith(".json")).length >= wikiPolicy.MAX_PENDING_WIKI_PROPOSALS)
					throw new Error("Pending Wiki review limit reached; review existing candidates first");
				await atomicJson(`${directory}/${proposal.id}.json`, proposal);
			});
			invalidateKnowledgeUi();
			return {
				id: proposal.id,
				status: "pending",
				path,
				project,
				tier: proposal.tier,
				...(proposal.batchId ? { batchId: proposal.batchId } : {}),
				proposalHash: proposal.proposalHash,
				sources,
				vaultWritten: false,
				scientificallyVerified: false,
				next: "User: run /obsidian-review to review the exact proposed change.",
			};
		});
	}

	// Host-only accumulation for repeated research rounds on the exact same topic.
	// It keeps one pending candidate, revalidates all earlier source versions, and
	// invalidates any stale UI preview by changing the proposal hash.
	async function mergeWikiProposal(
		service: StagingService & IndexedService,
		ticket: string,
		cwd: string,
		id: string,
		{ markdown, rationale, source_paths }: WikiMergeInput = {},
	) {
		wikiPolicy.checkWikiProposalId(id);
		return exclusive(`${rootFor(service)}:${id}`, () =>
			withKnowledgeBinding(service.binding, async () => {
				// evidenceReceipts itself rejects a missing list and validates every entry.
				const receipts = await service.evidenceReceipts(ticket, cwd, source_paths as string[]);
				const { project, sources: newSources } = receipts;
				requireTicketProject(project);
				const p = await loadProposal(service, id, project);
				if (p.status !== "pending")
					throw new Error("Only a pending Wiki candidate can accumulate another research round");
				if (Date.now() > p.createdAt + wikiPolicy.WIKI_PROPOSAL_MAX_AGE)
					throw new Error(
						"Pending Wiki candidate expired; review or replace it before accumulating more rounds",
					);
				const target = await currentNote(service, p.path);
				if ((target?.hash ?? null) !== (p.beforeHash ?? null))
					throw new Error("Wiki changed since the pending candidate was created");
				await verifySources(service, p);
				const updated = drafts.mergeWikiDraft(p, newSources, markdown, rationale, readReviewMode());
				if (Buffer.byteLength(JSON.stringify(updated, null, 2)) + 1 > 256 * 1024)
					throw new Error("Merged Wiki proposal exceeds the bounded review storage size");
				await exclusive(rootFor(service), () =>
					atomicJson(`${rootFor(service)}/pending/${p.id}.json`, updated),
				);
				invalidateKnowledgeUi();
				return {
					id: p.id,
					status: "pending",
					path: p.path,
					project,
					tier: updated.tier,
					...(updated.batchId ? { batchId: updated.batchId } : {}),
					proposalHash: updated.proposalHash,
					sources: updated.sources,
					merged: true,
					roundAdded: true,
					vaultWritten: false,
					scientificallyVerified: false,
					next: "User: review the accumulated exact change in Wiki review.",
				};
			}),
		);
	}

	const previewWikiProposal = (service: BoundService, id: string, project: string) =>
		withKnowledgeBinding(service.binding, () => reader.previewWikiProposal(service, id, project));
	const listWikiProposals = (service: BoundService, project: string) =>
		withKnowledgeBinding(service.binding, () => reader.listWikiProposals(service, project));
	const verifySources = (service: BoundService, p: Parameters<typeof verifyProposalSources>[2]) =>
		verifyProposalSources(currentNote, service, p);
	async function finish(
		service: BoundService,
		p: { id: string; proposalHash: string; tier?: KnowledgeProposalTier },
		status: string,
		review: WikiReviewAuthority = { actor: "human" },
		tier?: KnowledgeProposalTier,
	) {
		const effectiveTier = tier ?? p.tier;
		const updated = {
			...p,
			...(effectiveTier ? { tier: effectiveTier } : {}),
			status,
			reviewedAt: Date.now(),
			reviewMethod: review.actor,
			autoApplied: review.actor === "automatic",
			humanReviewed: review.actor === "human",
			scientificallyVerified: false,
		};
		await atomicJson(`${rootFor(service)}/reviewed/${p.id}.json`, updated);
		const pendingPath = `${rootFor(service)}/pending/${p.id}.json`;
		const pending = await io.state.read(pendingPath);
		if (pending) {
			// Pending records are untrusted JSON; a missing hash fails the comparison as before.
			if ((pending.value as { proposalHash?: unknown }).proposalHash !== p.proposalHash)
				throw new Error("Wiki proposal changed before recording review");
			await io.state.remove(pendingPath, pending.version);
		}
		invalidateKnowledgeUi();
	}
	// This is a host API. It is deliberately not exposed as a model tool with approved:true.
	// The UI command passes the exact preview hash after a fresh native user choice.
	async function decideWikiProposal(
		service: IndexedService,
		id: string,
		project: string,
		expectedHash: string,
		decision: string,
		review: WikiReviewAuthority = { actor: "human" },
	): Promise<any> {
		wikiPolicy.checkWikiProposalId(id);
		checkReviewAuthority(review, AUTOMATIC_AUTHORITY);
		if (decision !== "apply" && decision !== "reject") {
			throw new Error("Unknown review decision");
		}
		const lockKey = `${rootFor(service)}:${id}`;
		return exclusive(lockKey, () =>
			withKnowledgeBinding(service.binding, async () => {
				const p = await loadProposal(service, id, project);
				if (expectedHash !== p.proposalHash)
					throw new Error("The reviewed candidate changed; preview it again");
				if (p.status !== "pending") return { id, status: p.status, alreadyReviewed: true };
				if (decision === "reject") {
					await finish(service, p, "rejected", review);
					return { id, status: "rejected", vaultWritten: false };
				}
				if (service.binding.depositMode === "run-only")
					throw new Error("Wiki writes are disabled by run-only mode");
				if (Date.now() - p.createdAt > wikiPolicy.WIKI_PROPOSAL_MAX_AGE)
					throw new Error("Wiki proposal expired; regenerate it from current evidence");
				return exclusive(`${service.binding.vault}:wiki:${p.path}`, async () => {
					const current = await currentNote(service, p.path);
					const recovered = current?.hash === p.afterHash;
					const liveTier = resolveProposalTier(
						p,
						recovered ? p.before : (current?.text ?? null),
						readReviewMode(),
					);
					if (review.actor === "automatic") {
						assertAutoApplyAllowed(readReviewMode(), liveTier, p.after, recovered, Boolean(current));
					}
					if (!recovered) {
						if ((current?.hash ?? null) !== (p.beforeHash ?? null))
							throw new Error("Wiki changed after preview; no user edits were overwritten");
						await verifySources(service, p);
						const snapshotK2 = liveTier.tier === "K2" && review.actor === "automatic";
						await writeWithK2Snapshot(io, rootFor(service), p, snapshotK2, review, () =>
							io.files.write(service.binding, p.path, p.after, p.beforeHash ?? null, async () => {
								await withKnowledgeBinding(service.binding, async () => {});
								await verifySources(service, p);
							}),
						);
					}
					let reviewRecorded = true,
						recordError: string | null = null;
					try {
						await finish(service, p, "applied", review, liveTier.tier);
					} catch (error) {
						reviewRecorded = false;
						recordError = errorMessage(error);
					}
					const settled = await finalizeAppliedProposal(service, p, review, liveTier.tier, recovered, () =>
						Promise.resolve(),
					);
					return {
						...settled,
						id,
						status: "applied",
						path: p.path,
						tier: liveTier.tier,
						...(p.batchId ? { batchId: p.batchId } : {}),
						autoApplied: review.actor === "automatic",
						vaultWritten: true,
						recovered,
						reviewRecorded,
						recordError,
						humanReviewed: review.actor === "human",
						reviewMethod: review.actor,
					};
				});
			}),
		);
	}

	/**
	 * 自动审核模式下由宿主直接应用候选：新页面或此前由 Agent 生成且未被人工改过的页面直接写入；
	 * 已有人工内容、冲突或严格审核模式则保持 pending，返回原因，交给 Wiki 审核页。
	 */
	async function autoApplyWikiProposal(
		service: IndexedService,
		id: string,
		project: string,
		expectedHash: string,
	) {
		if (readReviewMode() !== "automatic")
			return { id, status: "pending", autoApplied: false, reason: "strict-review" };
		try {
			return await decideWikiProposal(service, id, project, expectedHash, "apply", {
				actor: "automatic",
				authority: AUTOMATIC_AUTHORITY,
			});
		} catch (error) {
			return {
				id,
				status: "pending",
				autoApplied: false,
				reason: String((error as { message?: unknown } | null)?.message || error).slice(0, 300),
			};
		}
	}

	// History contains exact before/after content; ownership is proven by a prior applied hash,
	// not by a marker a human may have typed into a page.
	async function wikiHistory(service: BoundService, project: string) {
		return withKnowledgeBinding(service.binding, async () => {
			const names = await io.state.list(`${rootFor(service)}/reviewed`).catch((error) => {
				if (errorCode(error) === "ENOENT") return null;
				throw error;
			});
			if (!names) return [];
			const items: WikiHistoryItem[] = [];
			for (const name of names.filter((n) => /^[0-9a-f-]{36}\.json$/.test(n))) {
				const record = await io.state.read(`${rootFor(service)}/reviewed/${name}`);
				// Other projects share this directory; corrupt records and revoked
				// reads must remain visible rather than becoming an empty history.
				const stored = record?.value as { project?: unknown } | null | undefined; // untrusted JSON
				if (record && typeof stored?.project === "string" && stored.project !== project) continue;
				const p = await loadProposal(service, name.slice(0, -5), project);
				if (p.status !== "applied") continue;
				items.push({
					id: p.id,
					path: p.path,
					beforeHash:
						typeof p.beforeHash === "string" && /^[0-9a-f]{64}$/.test(p.beforeHash) ? p.beforeHash : null,
					afterHash: p.afterHash,
					reviewedAt: p.reviewedAt,
					reviewMethod: p.reviewMethod,
					...(p.tier ? { tier: p.tier } : {}),
					...(p.batchId ? { batchId: p.batchId } : {}),
					...(typeof p.autoApplied === "boolean" ? { autoApplied: p.autoApplied } : {}),
				});
			}
			return items.sort((a, b) => b.reviewedAt - a.reviewedAt);
		});
	}
	// Host UI only; compare-and-swap protects edits made after the saved version.
	async function undoWikiUpdate(
		service: IndexedService,
		project: string,
		id: string,
		expectedHash: string,
	): Promise<{ status: "reverted"; path: string }> {
		wikiPolicy.checkWikiProposalId(id);
		return exclusive(`${rootFor(service)}:${id}`, () =>
			withKnowledgeBinding(service.binding, async () => {
				const p = await loadProposal(service, id, project);
				if (p.status !== "applied" || p.afterHash !== expectedHash)
					throw new Error("Refresh Wiki history before undo");
				return exclusive(`${service.binding.vault}:wiki:${p.path}`, async () => {
					const current = await currentNote(service, p.path);
					if (current?.hash !== p.afterHash)
						throw Object.assign(
							new Error("CONFLICT: Wiki changed since saving; undo would overwrite edits"),
							{ code: "CONFLICT" },
						);
					const check = () => withKnowledgeBinding(service.binding, async () => {});
					if (p.before === null) await io.files.remove(service.binding, p.path, p.afterHash, check);
					else await io.files.write(service.binding, p.path, p.before, p.afterHash, check);
					await finish(service, p, "reverted");
					await service.request("changed", { paths: [p.path] });
					return { status: "reverted" as const, path: p.path };
				});
			}),
		);
	}

	return {
		validateWikiSourcePaths: drafts.validateWikiSourcePaths,
		stageWikiProposal,
		mergeWikiProposal,
		previewWikiProposal,
		listWikiProposals,
		decideWikiProposal,
		autoApplyWikiProposal,
		wikiHistory,
		undoWikiUpdate,
	};
}
