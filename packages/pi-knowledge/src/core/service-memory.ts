import { embedTexts } from "./semantic-provider.js";
import { awaitSemanticDeadline, fingerprintFor, providerConfig } from "./service-evidence.js";
import type { KnowledgeServiceDependencies, KnowledgeServiceHost } from "./service-types.js";

/**
 * 记忆注入用的相关知识：复用知识库现有的词法索引与语义向量（同一 embedding 设置与索引，不另起服务）。
 * 语义命中排前，词法补齐；1.5s 截止，语义失败只退回词法。只读，不需要会话 ticket。
 */
export async function relatedForMemory(
	service: KnowledgeServiceHost,
	deps: KnowledgeServiceDependencies,
	{ query, project = "", limit = 4 }: { query: string; project?: string; limit?: number },
): Promise<{ path: string; title: string; text: string }[]> {
	const text = String(query || "").slice(0, 2000);
	if (!text.trim()) return [];
	const lexical = await service.request("search", { query: text.slice(0, 200), limit: 8, project });
	const byPath = new Map((lexical.hits || []).map((hit) => [hit.path, hit]));
	const order: string[] = [];
	const totalVectors = (lexical.semantic as { vectors?: unknown } | undefined)?.vectors;
	try {
		const settings = await deps.semantic.readSemanticSettings(service.binding.vaultId);
		const fingerprint = settings.enabled ? fingerprintFor(settings) : null;
		const scopedStatus =
			settings.enabled && totalVectors !== 0
				? await service.request("status", { fingerprint, project }).catch(() => null)
				: null;
		const scopedVectors = Number(
			(scopedStatus?.semanticScoped as { vectors?: unknown } | undefined)?.vectors,
		);
		if (
			settings.enabled &&
			fingerprint &&
			totalVectors !== 0 &&
			!(Number.isInteger(scopedVectors) && scopedVectors === 0)
		) {
			const controller = new AbortController();
			const timer = setTimeout(() => controller.abort(new Error("semantic deadline exceeded")), 1500);
			try {
				const embedded = await awaitSemanticDeadline(
					embedTexts(providerConfig(settings), [text], {
						signal: controller.signal,
						role: "query",
						localEmbedder: service.localEmbedder ?? deps.runtime.resolveLocalEmbedder(),
					}),
					controller,
				);
				const result = await service.request("semanticCandidates", {
					vector: embedded.vectors[0],
					fingerprint,
					project,
					limit: 8,
					minSimilarity: settings.minSimilarity,
				});
				const items = Array.isArray(result) ? result : Array.isArray(result?.items) ? result.items : [];
				for (const item of items) if (typeof item?.path === "string") order.push(item.path);
			} finally {
				clearTimeout(timer);
			}
		}
	} catch {
		// 语义不可用时只用词法
	}
	for (const hit of lexical.hits || []) order.push(hit.path);
	const out: { path: string; title: string; text: string }[] = [];
	const seen = new Set<string>();
	for (const path of order) {
		if (seen.has(path) || /(?:^|\/)(?:Runs|Explainers)\//i.test(path)) continue;
		seen.add(path);
		const hit = byPath.get(path);
		out.push({
			path,
			title: hit?.title || (path.split("/").pop() || "").replace(/\.md$/i, ""),
			text: typeof hit?.text === "string" ? hit.text.slice(0, 200) : "",
		});
		if (out.length >= limit) break;
	}
	return out;
}
