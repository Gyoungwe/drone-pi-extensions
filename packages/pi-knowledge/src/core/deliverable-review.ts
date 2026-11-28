import {
	type DeliverableReviewFinding,
	type DeliverableReviewResult,
	type DeliverableReviewSnapshot,
	type ReviewerTrigger,
	reviewContentHash,
	reviewRules,
} from "./deliverable-review-rules.js";

export {
	type DeliverableReviewFinding,
	type DeliverableReviewLocation,
	type DeliverableReviewResult,
	type DeliverableReviewSnapshot,
	type ReviewAttemptRecord,
	type ReviewDeliverableRecord,
	type ReviewerSeverity,
	type ReviewerTrigger,
	type ReviewReadReceipt,
	reviewDeliverable,
} from "./deliverable-review-rules.js";

export interface ReviewerModelProvider {
	provider: string;
	model?: string;
}

export interface ReviewerProviderSelection {
	provider: string;
	model?: string;
	independent: boolean;
	nonIndependentReason?: string;
}

export interface BackgroundReviewerOptions {
	timeoutMs?: number;
	maxPerSession?: number;
	review?: (
		snapshot: DeliverableReviewSnapshot,
	) => DeliverableReviewFinding[] | Promise<DeliverableReviewFinding[]>;
	/** Optional model-backed pass; the host selects the provider by provider id. */
	modelReview?: (
		snapshot: DeliverableReviewSnapshot,
		selection: ReviewerProviderSelection,
	) => DeliverableReviewFinding[] | Promise<DeliverableReviewFinding[]>;
	mainProvider?: string;
	providers?: readonly ReviewerModelProvider[];
	getProviders?: () => readonly ReviewerModelProvider[] | Promise<readonly ReviewerModelProvider[]>;
	useModel?: () => boolean | Promise<boolean>;
	onResult?: (
		sessionId: string,
		result: DeliverableReviewResult,
		trigger: ReviewerTrigger,
	) => void | Promise<void>;
	now?: () => number;
}

export interface BackgroundReviewerBridge {
	schedule(request: BackgroundReviewRequest): void;
	getCached?(sessionId: string, snapshot: DeliverableReviewSnapshot): DeliverableReviewResult | undefined;
	getFindings?(sessionId: string): readonly DeliverableReviewFinding[];
	clearSession?(sessionId: string): void;
}

export interface BackgroundReviewRequest {
	sessionId: string;
	snapshot: DeliverableReviewSnapshot;
	trigger: ReviewerTrigger;
	mainProvider?: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_PER_SESSION = 32;

export function selectReviewerProvider(
	mainProvider: string | undefined,
	providers: readonly ReviewerModelProvider[],
): ReviewerProviderSelection | null {
	const configured = providers.filter((item) => typeof item.provider === "string" && item.provider.trim());
	if (!configured.length) return null;
	const independent = mainProvider ? configured.find((item) => item.provider !== mainProvider) : undefined;
	if (independent) return { provider: independent.provider, model: independent.model, independent: true };
	const fallback = configured[0];
	return {
		provider: fallback?.provider ?? "",
		model: fallback?.model,
		independent: false,
		nonIndependentReason: "非独立审稿：没有配置其他 provider。",
	};
}

export class BackgroundReviewer {
	private readonly timeoutMs: number;
	private readonly maxPerSession: number;
	private readonly review: NonNullable<BackgroundReviewerOptions["review"]>;
	private readonly modelReview?: BackgroundReviewerOptions["modelReview"];
	private readonly mainProvider?: string;
	private readonly providers: readonly ReviewerModelProvider[];
	private readonly getProviders?: BackgroundReviewerOptions["getProviders"];
	private readonly useModel?: BackgroundReviewerOptions["useModel"];
	private readonly onResult?: BackgroundReviewerOptions["onResult"];
	private readonly now: () => number;
	private readonly cache = new Map<string, Map<string, Promise<DeliverableReviewResult>>>();
	private readonly results = new Map<string, Map<string, DeliverableReviewResult>>();
	private readonly counts = new Map<string, number>();
	private readonly emitted = new Map<string, Set<string>>();
	private readonly latest = new Map<string, Map<string, readonly DeliverableReviewFinding[]>>();
	private disposed = false;

	constructor(options: BackgroundReviewerOptions = {}) {
		this.timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		this.maxPerSession = Math.max(1, options.maxPerSession ?? DEFAULT_MAX_PER_SESSION);
		this.review = options.review ?? ((snapshot) => reviewRules(snapshot));
		this.modelReview = options.modelReview;
		this.mainProvider = options.mainProvider;
		this.providers = options.providers ?? [];
		this.getProviders = options.getProviders;
		this.useModel = options.useModel;
		this.onResult = options.onResult;
		this.now = options.now ?? Date.now;
	}

	private timeoutFinding(code: "review-timeout" | "review-budget-exhausted"): DeliverableReviewFinding {
		return {
			id: `${code}-${this.now()}`,
			code,
			severity: "medium",
			location: { kind: "body" },
			detail: code === "review-timeout" ? "后台审稿超过单次时间上限。" : "本会话后台审稿预算已用尽。",
			suggestion: "保留交付物，稍后重新触发审稿或由人工核对。",
			handled: false,
		};
	}

	private async runReviewPasses(request: BackgroundReviewRequest): Promise<DeliverableReviewFinding[]> {
		const ruleFindings = await this.review(request.snapshot);
		if (!this.modelReview || (this.useModel && !(await this.useModel()))) return ruleFindings;
		const providers = this.getProviders ? await this.getProviders() : this.providers;
		const selection = selectReviewerProvider(request.mainProvider ?? this.mainProvider, providers);
		if (!selection) return ruleFindings;
		const modelFindings = await this.modelReview(request.snapshot, selection);
		return selection.independent
			? [...ruleFindings, ...modelFindings]
			: [
					...ruleFindings,
					...modelFindings.map((finding) => ({
						...finding,
						independent: false,
						nonIndependentReason: selection.nonIndependentReason,
					})),
				];
	}

	private async executeWithTimeout(
		request: BackgroundReviewRequest,
		contentHash: string,
	): Promise<DeliverableReviewResult> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const findings = await Promise.race([
				Promise.resolve().then(() => this.runReviewPasses(request)),
				new Promise<DeliverableReviewFinding[]>((resolve) => {
					timer = setTimeout(() => resolve([this.timeoutFinding("review-timeout")]), this.timeoutMs);
				}),
			]);
			return { contentHash, findings };
		} catch {
			return { contentHash, findings: [this.timeoutFinding("review-timeout")] };
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private storeSessionResult(
		request: BackgroundReviewRequest,
		sessionCache: Map<string, Promise<DeliverableReviewResult>>,
		contentHash: string,
		result: DeliverableReviewResult,
	): void {
		if (this.disposed || this.cache.get(request.sessionId) !== sessionCache) return;
		const resultCache = this.results.get(request.sessionId) ?? new Map<string, DeliverableReviewResult>();
		resultCache.set(contentHash, result);
		this.results.set(request.sessionId, resultCache);
		const latest =
			this.latest.get(request.sessionId) ?? new Map<string, readonly DeliverableReviewFinding[]>();
		const targets = request.snapshot.deliverables?.map((item) => item.id) ?? [];
		for (const target of targets.length ? targets : ["body"]) latest.set(target, result.findings);
		this.latest.set(request.sessionId, latest);
	}

	async reviewOnce(request: BackgroundReviewRequest): Promise<DeliverableReviewResult> {
		const contentHash = reviewContentHash(request.snapshot);
		const sessionCache =
			this.cache.get(request.sessionId) ?? new Map<string, Promise<DeliverableReviewResult>>();
		this.cache.set(request.sessionId, sessionCache);
		const cached = sessionCache.get(contentHash);
		if (cached) return cached;
		if ((this.counts.get(request.sessionId) ?? 0) >= this.maxPerSession) {
			const result = { contentHash, findings: [this.timeoutFinding("review-budget-exhausted")] };
			const promise = Promise.resolve(result);
			sessionCache.set(contentHash, promise);
			const resultCache = this.results.get(request.sessionId) ?? new Map<string, DeliverableReviewResult>();
			resultCache.set(contentHash, result);
			this.results.set(request.sessionId, resultCache);
			return promise;
		}
		this.counts.set(request.sessionId, (this.counts.get(request.sessionId) ?? 0) + 1);
		const promise = this.executeWithTimeout(request, contentHash);
		sessionCache.set(contentHash, promise);
		void promise.then((result) => this.storeSessionResult(request, sessionCache, contentHash, result));
		return promise;
	}

	getCached(sessionId: string, snapshot: DeliverableReviewSnapshot): DeliverableReviewResult | undefined {
		const contentHash = reviewContentHash(snapshot);
		return this.results.get(sessionId)?.get(contentHash);
	}

	schedule(request: BackgroundReviewRequest): void {
		// Defer even the pure rules so the tool/event caller always returns first.
		setTimeout(() => {
			if (this.disposed) return;
			void this.reviewOnce(request)
				.then((result) => {
					if (this.disposed) return;
					const emitted = this.emitted.get(request.sessionId) ?? new Set<string>();
					const key = result.findings[0]?.code === "review-budget-exhausted" ? "budget" : result.contentHash;
					if (emitted.has(key)) return;
					emitted.add(key);
					this.emitted.set(request.sessionId, emitted);
					return this.onResult?.(request.sessionId, result, request.trigger);
				})
				.catch(() => undefined);
		}, 0);
	}

	getFindings(sessionId: string): readonly DeliverableReviewFinding[] {
		return [
			...new Map(
				[...(this.latest.get(sessionId)?.values() ?? [])].flat().map((finding) => [finding.id, finding]),
			).values(),
		];
	}

	clearSession(sessionId: string): void {
		this.cache.delete(sessionId);
		this.results.delete(sessionId);
		this.counts.delete(sessionId);
		this.emitted.delete(sessionId);
		this.latest.delete(sessionId);
	}

	dispose(): void {
		this.disposed = true;
		this.cache.clear();
		this.results.clear();
		this.counts.clear();
		this.emitted.clear();
		this.latest.clear();
	}
}
