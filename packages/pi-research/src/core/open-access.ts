import {
	normalizePmcid as runtimeNormalizePmcid,
	normalizePmid as runtimeNormalizePmid,
} from "@gyoungwe/node-runtime/identifiers";
import * as creds from "../host-credentials.js";
import { normalizeDoi } from "./literature-receipt.js";

/**
 * 合法开放获取（OA）全文定位：仅查询公开元数据服务（Europe PMC / PMC Cloud / Unpaywall /
 * OpenAlex / Semantic Scholar / Crossref），按可信度排序给出 PDF 候选，不下载正文。
 */
export const OA_SOURCES = Object.freeze([
	"europepmc",
	"pmc-cloud",
	"unpaywall",
	"openalex",
	"semanticscholar",
	"crossref",
]);
export const PMC_CLOUD_BASE = "https://pmc-oa-opendata.s3.amazonaws.com";
const PMC_CLOUD_MAX_VERSIONS = 3;
export const OA_DEFAULT_TIMEOUT_MS = 12_000;
export const OA_MAX_CANDIDATES = 8;
const DEFAULT_EMAIL_ENV = ["PI_RESEARCH_CONTACT_EMAIL", "DRONE_CONTACT_EMAIL", "UNPAYWALL_EMAIL"]; // legacy until 2.0

export interface OpenAccessCandidate {
	url: string;
	source: string;
	kind: string;
	license: string | null;
	version: string | null;
	hostType: string | null;
	note: string | null;
}

export interface OpenAccessQuery {
	source: string;
	status: "ok" | "error" | "skipped";
	detail: string | null;
}

export interface OpenAccessResolution {
	doi: string | null;
	pmcid: string | null;
	pmid: string | null;
	title: string | null;
	oaStatus: string | null;
	license: string | null;
	candidates: OpenAccessCandidate[];
	queried: OpenAccessQuery[];
}

export interface OpenAccessOptions {
	doi?: unknown;
	pmcid?: unknown;
	pmid?: unknown;
	email?: unknown;
	fetchImpl?: FetchImpl;
	timeoutMs?: number;
	signal?: AbortSignal;
	sources?: readonly string[];
	maxCandidates?: number;
	env?: Record<string, string | undefined>;
	events?: creds.CredentialEvents;
	openalexApiKey?: string;
	s2ApiKey?: string;
}

type FetchImpl = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
type JsonResponse = { ok: boolean; status: number; detail?: string; body?: any };

export const normalizePmcid = (value: unknown): string | null => runtimeNormalizePmcid(value, true);
export const normalizePmid = (value: unknown): string | null => runtimeNormalizePmid(value);
/** 联系邮箱：参数 → 环境变量；Unpaywall 要求提供，OpenAlex 用它进入礼貌池。 */
export function contactEmail(
	explicit: unknown,
	env: Record<string, string | undefined> = process.env,
): string | null {
	const candidates = [explicit, ...DEFAULT_EMAIL_ENV.map((key) => env[key])];
	for (const value of candidates) {
		const email = String(value || "").trim();
		if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return email;
	}
	return null;
}

const httpsUrl = (value: unknown): string | null => {
	const text = String(value || "").trim();
	if (!/^https?:\/\//i.test(text)) return null;
	try {
		const url = new URL(text);
		if (url.protocol === "ftp:") return null;
		return url.href;
	} catch {
		return null;
	}
};
/** PMC Cloud 元数据里的 s3:// 路径有同名的公开 https 读取地址（保留 md5 查询参数）。 */
export const pmcCloudHttps = (value: unknown): string | null => {
	const text = String(value || "").trim();
	if (/^s3:\/\/pmc-oa-opendata\//i.test(text))
		return `${PMC_CLOUD_BASE}/${text.replace(/^s3:\/\/pmc-oa-opendata\//i, "")}`;
	return text.startsWith(`${PMC_CLOUD_BASE}/`) ? text : null;
};

type FetchOpts = {
	timeoutMs: number;
	signal?: AbortSignal;
	accept?: string;
	headers?: Record<string, string>;
	secrets?: readonly (string | undefined)[];
};

async function fetchJson(fetchImpl: FetchImpl, url: string, opts: FetchOpts): Promise<JsonResponse> {
	const { timeoutMs, signal, accept = "application/json", headers, secrets = [] } = opts;
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const onAbort = () => controller.abort();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const response = await creds.fetchWithSafeRedirects(fetchImpl, url, {
			signal: controller.signal,
			headers: { accept, ...headers },
			maxRedirects: 5,
		});
		const text = await response.text();
		if (!response.ok) return { ok: false, status: response.status, detail: `HTTP ${response.status}` };
		if (accept === "application/json") {
			try {
				return { ok: true, status: response.status, body: JSON.parse(text) };
			} catch {
				return { ok: false, status: response.status, detail: "invalid JSON" };
			}
		}
		return { ok: true, status: response.status, body: text };
	} catch (error: unknown) {
		const raw = error instanceof Error ? error.message : "fetch failed";
		const isAbort = error instanceof Error && error.name === "AbortError";
		const detail = isAbort ? "timeout" : creds.redactSecretsFromText(raw, secrets);
		return { ok: false, status: 0, detail };
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
	}
}

function makeCollector(limit: number): {
	candidates: OpenAccessCandidate[];
	add: (candidate: Partial<OpenAccessCandidate> & { url?: unknown; source?: string }) => boolean;
} {
	const seen = new Set();
	const candidates: OpenAccessCandidate[] = [];
	return {
		candidates,
		add(candidate) {
			const url = httpsUrl(candidate?.url);
			if (!url || seen.has(url) || candidates.length >= limit) return false;
			seen.add(url);
			candidates.push({
				url,
				source: candidate.source || "unknown",
				kind: candidate.kind || "pdf",
				license: candidate.license || null,
				version: candidate.version || null,
				hostType: candidate.hostType || null,
				note: candidate.note || null,
			});
			return true;
		},
	};
}

/**
 * 解析开放获取候选。返回 { doi, pmcid, pmid, oaStatus, license, candidates[], queried[] }。
 * 每个来源独立超时、独立失败；来源顺序即候选顺序（Europe PMC / PMC 官方文件优先于聚合器）。
 */
export async function resolveOpenAccess({
	doi,
	pmcid,
	pmid,
	email,
	fetchImpl = globalThis.fetch,
	timeoutMs = OA_DEFAULT_TIMEOUT_MS,
	signal,
	sources = OA_SOURCES,
	maxCandidates = OA_MAX_CANDIDATES,
	env = process.env,
	events,
	openalexApiKey,
	s2ApiKey,
}: OpenAccessOptions = {}): Promise<OpenAccessResolution> {
	if (typeof fetchImpl !== "function") throw new Error("fetch is unavailable");
	const identity = { doi: normalizeDoi(doi), pmcid: normalizePmcid(pmcid), pmid: normalizePmid(pmid) };
	if (!identity.doi && !identity.pmcid && !identity.pmid)
		throw new Error("open-access resolution needs a DOI, PMCID or PMID");
	const enabled = new Set(sources);
	const mail = contactEmail(email, env);
	const collector = makeCollector(maxCandidates);
	const queried: OpenAccessQuery[] = [];
	const activeSecrets: string[] = [];
	const meta = { oaStatus: null, license: null, title: null };
	const note = (source: string, status: OpenAccessQuery["status"], detail?: string) =>
		queried.push({ source, status, detail: detail || null });
	const opts = { timeoutMs, signal };

	// 1. Europe PMC：身份补全（PMCID / PMID / DOI）与 OA 标记
	let epmc = null;
	if (enabled.has("europepmc")) {
		const query = identity.doi
			? `DOI:"${identity.doi}"`
			: identity.pmcid
				? `PMCID:${identity.pmcid}`
				: `EXT_ID:${identity.pmid} AND SRC:MED`;
		const url = `https://www.ebi.ac.uk/europepmc/webservices/rest/search?query=${encodeURIComponent(query)}&format=json&resultType=lite&pageSize=5`;
		const result = await fetchJson(fetchImpl, url, opts);
		if (!result.ok) note("europepmc", "error", result.detail);
		else {
			const hits = Array.isArray(result.body?.resultList?.result) ? result.body.resultList.result : [];
			const hit =
				hits.find((h: any) => identity.doi && normalizeDoi(h.doi) === identity.doi) ||
				hits.find((h: any) => identity.pmcid && normalizePmcid(h.pmcid) === identity.pmcid) ||
				hits.find((h: any) => identity.pmid && normalizePmid(h.pmid) === identity.pmid) ||
				null;
			if (!hit) note("europepmc", "ok", "no record");
			else {
				identity.pmcid = identity.pmcid || normalizePmcid(hit.pmcid);
				identity.pmid = identity.pmid || normalizePmid(hit.pmid);
				identity.doi = identity.doi || normalizeDoi(hit.doi);
				meta.title = hit.title || null;
				epmc = { isOa: hit.isOpenAccess === "Y", inEpmc: hit.inEPMC === "Y" };
				note(
					"europepmc",
					"ok",
					`${identity.pmcid || "no PMCID"}; isOpenAccess=${hit.isOpenAccess || "?"}; inEPMC=${hit.inEPMC || "?"}; hasPDF=${hit.hasPDF || "?"}`,
				);
			}
		}
	}

	// 2. PMC Cloud（官方文章数据集）：按版本读取元数据，取 pdf_url；发表版优先于作者手稿
	let pmcCloudQueried: string | null = null;
	const pmcCloud = async () => {
		if (!enabled.has("pmc-cloud") || !identity.pmcid || pmcCloudQueried === identity.pmcid) return;
		pmcCloudQueried = identity.pmcid;
		const versions = [];
		let errors = 0;
		for (let v = 1; v <= PMC_CLOUD_MAX_VERSIONS; v += 1) {
			const url = `${PMC_CLOUD_BASE}/metadata/${identity.pmcid}.${v}.json`;
			const result = await fetchJson(fetchImpl, url, opts);
			if (!result.ok) {
				if (result.status !== 404 && result.status !== 403) errors += 1;
				continue;
			}
			const record = result.body || {};
			versions.push({
				version: v,
				manuscript: record.is_manuscript === true,
				openAccess: record.is_pmc_openaccess === true,
				license: record.license_code || null,
				pdf: pmcCloudHttps(record.pdf_url),
				doi: normalizeDoi(record.doi),
			});
		}
		if (!versions.length) {
			note(
				"pmc-cloud",
				errors ? "error" : "ok",
				errors ? `${errors} metadata request(s) failed` : "not in PMC article datasets",
			);
			return;
		}
		versions.sort((a, b) => Number(a.manuscript) - Number(b.manuscript) || a.version - b.version);
		let added = 0;
		for (const record of versions) {
			if (identity.doi && record.doi && record.doi !== identity.doi) continue;
			if (
				record.pdf &&
				collector.add({
					url: record.pdf,
					source: "pmc-cloud",
					kind: "pdf",
					license: record.license,
					version: record.manuscript ? "acceptedVersion" : "publishedVersion",
					hostType: "repository",
					note: `PMC article datasets v${record.version}`,
				})
			)
				added += 1;
			meta.license = meta.license || record.license;
		}
		note("pmc-cloud", "ok", `${versions.length} version(s); ${added} pdf link(s)`);
	};
	await pmcCloud();

	// 3. Europe PMC 渲染 PDF（OA 或已入库文章；站点有 Cloudflare 校验，失败就交给后面的来源）
	if (enabled.has("europepmc") && identity.pmcid && epmc && (epmc.isOa || epmc.inEpmc)) {
		collector.add({
			url: `https://europepmc.org/articles/${identity.pmcid}?pdf=render`,
			source: "europepmc",
			kind: "pdf",
			license: epmc.isOa ? "open-access" : null,
			note: "Europe PMC rendered PDF",
		});
		collector.add({
			url: `https://europepmc.org/backend/ptpmcrender.fcgi?accid=${identity.pmcid}&blobtype=pdf`,
			source: "europepmc",
			kind: "pdf",
			license: epmc.isOa ? "open-access" : null,
			note: "Europe PMC render backend",
		});
	}

	// 4. Unpaywall（需要邮箱）
	if (enabled.has("unpaywall") && identity.doi) {
		if (!mail) note("unpaywall", "skipped", "no contact email (set PI_RESEARCH_CONTACT_EMAIL)");
		else {
			const url = `https://api.unpaywall.org/v2/${encodeURIComponent(identity.doi)}?email=${encodeURIComponent(mail)}`;
			const result = await fetchJson(fetchImpl, url, opts);
			if (!result.ok) note("unpaywall", result.status === 404 ? "ok" : "error", result.detail);
			else {
				const body = result.body || {};
				meta.oaStatus = body.oa_status || meta.oaStatus;
				const locations = [
					body.best_oa_location,
					...(Array.isArray(body.oa_locations) ? body.oa_locations : []),
				].filter(Boolean);
				let added = 0;
				for (const loc of locations) {
					if (
						collector.add({
							url: loc.url_for_pdf,
							source: "unpaywall",
							kind: "pdf",
							license: loc.license || null,
							version: loc.version || null,
							hostType: loc.host_type || null,
						})
					)
						added += 1;
					meta.license = meta.license || loc.license || null;
				}
				note(
					"unpaywall",
					"ok",
					`is_oa=${body.is_oa === true}; oa_status=${body.oa_status || "?"}; ${added} pdf link(s)`,
				);
			}
		}
	}

	// 5. OpenAlex
	if (enabled.has("openalex") && identity.doi) {
		const oaKey = await creds.resolveHostApiKey(openalexApiKey, events, "openalex");
		if (oaKey) activeSecrets.push(oaKey);
		const qs = new URLSearchParams([
			...(mail ? [["mailto", mail]] : []),
			...(oaKey ? [["api_key", oaKey]] : []),
		]).toString();
		const url = `https://api.openalex.org/works/doi:${encodeURIComponent(identity.doi)}${qs ? `?${qs}` : ""}`;
		const result = await fetchJson(fetchImpl, url, { ...opts, secrets: [oaKey] });
		if (!result.ok) note("openalex", result.status === 404 ? "ok" : "error", result.detail);
		else {
			const work = result.body || {};
			meta.oaStatus = meta.oaStatus || work.open_access?.oa_status || null;
			const locations = [
				work.best_oa_location,
				...(Array.isArray(work.locations) ? work.locations : []),
			].filter((loc) => loc && loc.is_oa !== false);
			let added = 0;
			for (const loc of locations) {
				if (
					collector.add({
						url: loc.pdf_url,
						source: "openalex",
						kind: "pdf",
						license: loc.license || null,
						version: loc.version || null,
						hostType: loc.source?.type || null,
					})
				)
					added += 1;
			}
			if (identity.pmcid == null && work.ids?.pmcid)
				identity.pmcid = normalizePmcid(String(work.ids.pmcid).split("/").pop());
			note("openalex", "ok", `is_oa=${work.open_access?.is_oa === true}; ${added} pdf link(s)`);
		}
	}

	// 6. Semantic Scholar
	if (enabled.has("semanticscholar") && identity.doi) {
		const s2Key = await creds.resolveHostApiKey(s2ApiKey, events, "semantic-scholar");
		if (s2Key) activeSecrets.push(s2Key);
		const url = `https://api.semanticscholar.org/graph/v1/paper/DOI:${encodeURIComponent(identity.doi)}?fields=openAccessPdf,externalIds,isOpenAccess`;
		const headers = s2Key ? { "x-api-key": s2Key } : undefined;
		const result = await fetchJson(fetchImpl, url, { ...opts, headers, secrets: [s2Key] });
		if (!result.ok) note("semanticscholar", result.status === 404 ? "ok" : "error", result.detail);
		else {
			const paper = result.body || {};
			const added = collector.add({
				url: paper.openAccessPdf?.url,
				source: "semanticscholar",
				kind: "pdf",
				license: paper.openAccessPdf?.license || null,
				note: paper.openAccessPdf?.status || null,
			});
			if (!identity.pmcid && paper.externalIds?.PubMedCentral)
				identity.pmcid = normalizePmcid(paper.externalIds.PubMedCentral);
			const arxiv = paper.externalIds?.ArXiv;
			if (arxiv && /^[0-9]{4}\.[0-9]{4,5}(v\d+)?$/.test(String(arxiv)))
				collector.add({
					url: `https://arxiv.org/pdf/${arxiv}`,
					source: "semanticscholar",
					kind: "pdf",
					note: "arXiv",
				});
			note(
				"semanticscholar",
				"ok",
				`isOpenAccess=${paper.isOpenAccess === true}; ${added ? 1 : 0} pdf link(s)`,
			);
		}
	}

	// 7. Crossref 登记的全文链接（可能需要订阅；只尝试，不绕过）
	if (enabled.has("crossref") && identity.doi) {
		const url = `https://api.crossref.org/works/${encodeURIComponent(identity.doi)}${mail ? `?mailto=${encodeURIComponent(mail)}` : ""}`;
		const result = await fetchJson(fetchImpl, url, opts);
		if (!result.ok) note("crossref", result.status === 404 ? "ok" : "error", result.detail);
		else {
			const message = result.body?.message || {};
			let added = 0;
			for (const link of Array.isArray(message.link) ? message.link : []) {
				if (String(link["content-type"] || "").toLowerCase() !== "application/pdf") continue;
				if (
					collector.add({
						url: link.URL,
						source: "crossref",
						kind: "pdf",
						license: Array.isArray(message.license) ? message.license[0]?.URL || null : null,
						note: link["intended-application"] || null,
					})
				)
					added += 1;
			}
			note("crossref", "ok", `${added} publisher pdf link(s)`);
		}
	}

	// 聚合器补出了 PMCID（Europe PMC 没查到时）：再查一次官方数据集
	await pmcCloud();

	return creds.redactPayloadSecrets(
		{ ...identity, ...meta, candidates: collector.candidates, queried },
		activeSecrets,
	);
}

export default { resolveOpenAccess, contactEmail, normalizePmcid, normalizePmid, pmcCloudHttps, OA_SOURCES };
