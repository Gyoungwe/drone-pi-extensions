/**
 * Deterministic topic/contradiction overlap matcher for `locked: true` Core Profile rules.
 * Combines normalized Latin tokens (including 3-char domain acronyms), boilerplate-stripped
 * CJK bigrams, and explicit override/negation cues.
 */

const LATIN_STOPWORDS = new Set(
	(
		"the and for with from that this these those not are was were been being have has had will can may " +
		"use using used all any always never default only must should prefer instead avoid change switch replace " +
		"into without about after before between each every other same such some more most very also just still " +
		"already than then when what where which our your its project projects user users data file files note notes " +
		"code script scripts format style mode rule rules type name path line list text table result results report " +
		"analysis research output outputs input inputs value values item items page pages info true false null none " +
		"auto main base keep make need want like save read write check test tests build run work time date dont cant " +
		"wont cannot per via but out off too now how why who yes yet end top new old one two set get add try log doc " +
		"dir tmp app min max avg sum num str int err msg ref src dst non pre sub is to in of on at by as be or an if " +
		"it no so up do we my he me us ok"
	).split(" "),
);

const CJK_STOP_PHRASE_RE =
	/(?:本项目|本课题|当前项目|所有|默认|必须|严禁|不要|别用|不用|不再|以后|总是|统一|固定|使用|采用|进行|可以|需要|我们|用户|项目|课题|改为|改用|改成|换成|换为|取消|放弃|替代|偏好|保持|确保|尽量|优先|直接|不能|禁止|避免|保存|记录|文件|数据|结果|内容|这个|一个|如果|或者|以及|通过|用于)/gu;

const OVERRIDE_CUE_RE =
	/(?:改为|改用|改成|换成|换为|不用|不要|别用|不再|取消|放弃|替代|放宽|调整|修改|严禁|禁止|\b(?:instead|replace|switch|change|drop|stop|avoid|never|not|don't|dont|cannot|no\s+longer|rather\s+than)\b)/iu;

const LATIN_TOKEN_RE = /[a-z0-9][a-z0-9._-]{1,}/gu;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,}/gu;

function extractOverlapSignals(raw: string): {
	readonly normalized: string;
	readonly latin: Set<string>;
	readonly cjkBigrams: Set<string>;
	readonly hasOverrideCue: boolean;
} {
	const normalized = raw.normalize("NFKC").toLowerCase().replaceAll(/\s+/gu, " ").trim();
	const hasOverrideCue = OVERRIDE_CUE_RE.test(normalized);
	const latin = new Set<string>();
	for (const match of normalized.matchAll(LATIN_TOKEN_RE)) {
		const token = match[0];
		if (!LATIN_STOPWORDS.has(token)) latin.add(token);
		for (const part of token.split(/[._-]+/u)) {
			if (part.length >= 2 && !LATIN_STOPWORDS.has(part)) latin.add(part);
		}
	}
	const cjkBigrams = new Set<string>();
	const strippedCjk = normalized.replaceAll(CJK_STOP_PHRASE_RE, " ");
	for (const match of strippedCjk.matchAll(CJK_RUN_RE)) {
		const run = match[0];
		for (let i = 0; i < run.length - 1; i += 1) cjkBigrams.add(run.slice(i, i + 2));
	}
	return { normalized, latin, cjkBigrams, hasOverrideCue };
}

/** Detect topic/keyword overlap or contradiction via normalized Latin tokens + CJK bigrams. */
export function overlapsLockedRuleText(candidateText: string, ruleText: string): boolean {
	const a = extractOverlapSignals(candidateText);
	const b = extractOverlapSignals(ruleText);
	if (!a.normalized || !b.normalized) return false;
	if (a.normalized === b.normalized) return true;
	if (
		a.normalized.length >= 8 &&
		b.normalized.length >= 8 &&
		(a.normalized.includes(b.normalized) || b.normalized.includes(a.normalized))
	) {
		return true;
	}
	let latinHits = 0;
	let alphaLatinHits = 0;
	let hasDistinctiveLatin = false;
	for (const token of a.latin) {
		if (!b.latin.has(token)) continue;
		latinHits += 1;
		if (/[a-z]/u.test(token)) {
			alphaLatinHits += 1;
			if (token.length >= 3) hasDistinctiveLatin = true;
		}
	}
	let cjkHits = 0;
	for (const bigram of a.cjkBigrams) {
		if (b.cjkBigrams.has(bigram)) cjkHits += 1;
	}
	if (hasDistinctiveLatin || latinHits >= 2 || cjkHits >= 2 || (latinHits >= 1 && cjkHits >= 1)) return true;
	return (a.hasOverrideCue || b.hasOverrideCue) && (alphaLatinHits >= 1 || cjkHits >= 1);
}
