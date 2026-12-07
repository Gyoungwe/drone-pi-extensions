import { sha256Hex } from "@gyoungwe/node-runtime/digest";
import { assertSafeSlugValue } from "./kb-tidy-mode-b-paths.js";

/** Max slug length (leaves headroom for `-2` collision suffixes and `drone-note/1`'s 96-char project limit). */
export const MAX_SLUG_LENGTH = 80;

/**
 * Deterministic Chinese/mixed project-name to ASCII slug converter.
 * Never returns an empty string for valid non-empty names; guarantees output
 * matches `PROJECT_SLUG` (`/^[a-z0-9]+(?:-[a-z0-9]+)*$/`).
 */
const CJK_GLOSSARY: ReadonlyArray<readonly [string, string]> = [
	["比较基因组学", "comparative-genomics"],
	["比较基因组", "comparative-genomics"],
	["水陆梯度", "aquatic-terrestrial-gradient"],
	["太行山脉", "taihang-mountains"],
	["水生昆虫", "aquatic-insects"],
	["单倍二倍体", "haplodiploidy"],
	["基因家族", "gene-family"],
	["博士复试", "phd-interview"],
	["系统发育", "phylogeny"],
	["微生物组", "microbiome"],
	["转录组", "transcriptome"],
	["基因组", "genome"],
	["线粒体", "mitochondria"],
	["太行山", "taihang"],
	["燕山", "yanshan"],
	["昆虫", "insects"],
	["草蛉", "lacewing"],
	["蚜虫", "aphid"],
	["其他", "other"],
	["进化", "evolution"],
	["选择", "selection"],
	["分析", "analysis"],
	["实验", "experiment"],
	["流程", "pipeline"],
	["方法", "method"],
	["课题", "project"],
	["项目", "project"],
	["研究", "research"],
	["设计", "design"],
	["方案", "plan"],
	["报告", "report"],
	["论文", "paper"],
	["文献", "literature"],
	["数据", "data"],
	["资料", "materials"],
	["笔记", "notes"],
	["成本", "cost"],
	["测试", "test"],
	["草稿", "draft"],
	["综述", "review"],
	["概念", "concept"],
	["工具", "tools"],
	["脚本", "scripts"],
	["模型", "model"],
	["结构", "structure"],
	["蛋白", "protein"],
	["物种", "species"],
	["生态", "ecology"],
	["气候", "climate"],
	["地理", "geography"],
	["标本", "specimen"],
	["分类", "taxonomy"],
	["多样性", "diversity"],
];

const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LEADING_INDEX = /^\d{1,3}(?:\.\d{1,3})*[\s._-]+/u;

function cleanAsciiSlug(input: string): string {
	return input
		.normalize("NFKD")
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/gu, "-")
		.replaceAll(/^-+|-+$/gu, "")
		.replaceAll(/-{2,}/gu, "-");
}

function transliterateCjk(input: string): { text: string; hasUnmappedCjk: boolean } {
	let text = input;
	for (const [term, en] of CJK_GLOSSARY) {
		if (text.includes(term)) text = text.replaceAll(term, `-${en}-`);
	}
	return { text, hasUnmappedCjk: CJK_CHAR.test(text) };
}

function capSlugLength(slug: string, seed: string): string {
	if (slug.length <= MAX_SLUG_LENGTH) return slug;
	const hash = sha256Hex(seed.normalize("NFC")).slice(0, 6);
	const prefix = slug.slice(0, MAX_SLUG_LENGTH - 7).replace(/-+$/u, "");
	return prefix ? `${prefix}-${hash}` : `proj-${hash}`;
}

/**
 * Converts a project folder name (ASCII, Chinese, Johnny.Decimal, or mixed) into a deterministic,
 * human-readable ASCII slug. Explicit `overrides` win when provided and are strictly validated.
 */
export function slugifyProjectName(raw: string, overrides?: Readonly<Record<string, string>>): string {
	const trimmed = raw.trim();
	const override = overrides?.[raw] ?? overrides?.[trimmed];
	if (override !== undefined) {
		const safe = assertSafeSlugValue(override, `slugOverrides[${raw}]`);
		const cleaned = cleanAsciiSlug(safe);
		if (!cleaned) throw new Error(`slugOverrides[${raw}] must produce a non-empty ASCII slug`);
		return capSlugLength(cleaned, safe);
	}
	if (!trimmed) return "";

	const stripped = trimmed.replace(LEADING_INDEX, "").trim() || trimmed;
	const { text, hasUnmappedCjk } = transliterateCjk(stripped);
	const base = cleanAsciiSlug(text);

	if (!hasUnmappedCjk && base) return capSlugLength(base, trimmed);
	const hash = sha256Hex(trimmed.normalize("NFC")).slice(0, 6);
	return capSlugLength(base ? `${base}-${hash}` : `proj-${hash}`, trimmed);
}

/**
 * Allocates unique deterministic slugs for a list of raw project names, resolving collisions
 * (case-insensitively for macOS safety) with `-2`, `-3`, ... suffixes in sorted order.
 */
export function allocateProjectSlugs(
	names: readonly string[],
	overrides?: Readonly<Record<string, string>>,
): Map<string, string> {
	if (overrides) {
		for (const [key, value] of Object.entries(overrides)) {
			const safe = assertSafeSlugValue(value, `slugOverrides[${key}]`);
			if (!cleanAsciiSlug(safe)) throw new Error(`slugOverrides[${key}] must produce a non-empty ASCII slug`);
		}
	}
	const result = new Map<string, string>();
	const used = new Set<string>();
	const sorted = [...new Set(names)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

	for (const name of sorted) {
		const candidate = slugifyProjectName(name, overrides) || "project";
		let finalSlug = candidate;
		let suffix = 2;
		while (used.has(finalSlug.toLowerCase())) {
			finalSlug = `${candidate}-${suffix}`;
			suffix++;
		}
		used.add(finalSlug.toLowerCase());
		result.set(name, finalSlug);
	}
	return result;
}
