import { expect, it } from "vitest";
import { validateToolFrame } from "../src/agy-frame-guard.js";
import { diagnostic } from "../src/agy-stream.js";
import {
	extractBalancedJsonObject,
	flushLimit,
	parseToolCalls,
	parseToolJson,
	repairToolJsonString,
	stripProtocolStutter,
} from "../src/agy-tool-parse.js";
import { AgyDiagnosticError, estimateActiveContextTokens, evaluateAcpRotation } from "../src/agy-usage.js";

it("repairs LaTeX backslashes while preserving valid JSON escapes and unicode sequences", () => {
	const raw = String.raw`<pi_tool>{"name":"write","arguments":{"path":"plan.md","content":"$\alpha + \mu \le 0.05 \pm 0.01$ p\_val 5\% \u003c 1 \uXYZ\nnext"}}</pi_tool>`;
	const res = parseToolCalls(raw, []);
	expect(res.invalid).toBe(0);
	expect(res.truncated).toBe(false);
	expect(res.calls).toEqual([
		{
			name: "write",
			arguments: {
				path: "plan.md",
				content: `${String.raw`$\alpha + \mu \le 0.05 \pm 0.01$ p\_val 5\% < 1 \uXYZ`}\nnext`,
			},
		},
	]);
	expect(parseToolJson(String.raw`{"v":"\sigma \gamma \beta \cdot \ge \left \right"}`)).toEqual({
		v: `${String.raw`\sigma \gamma`} \beta ${String.raw`\cdot \ge \left`} \right`,
	});
	expect(repairToolJsonString('{"a":"ok"}')).toBe('{"a":"ok"}');
});

it("repairs raw unescaped newlines, carriage returns, and tabs inside JSON string values", () => {
	const raw = '<pi_tool>{"name":"write","arguments":{"content":"line 1\nline 2\tcol\r\nline 3"}}</pi_tool>';
	const res = parseToolCalls(raw, []);
	expect(res.invalid).toBe(0);
	expect(res.calls).toEqual([{ name: "write", arguments: { content: "line 1\nline 2\tcol\r\nline 3" } }]);
});

it("recovers a tool call whose arguments contain a literal </pi_tool> closing tag", () => {
	const raw =
		'Intro.\n<pi_tool>{"name":"write","arguments":{"content":"close with </pi_tool> tag"}}</pi_tool>';
	const res = parseToolCalls(raw, []);
	expect(res.invalid).toBe(0);
	expect(res.prose).toBe("Intro.");
	expect(res.calls).toEqual([{ name: "write", arguments: { content: "close with </pi_tool> tag" } }]);
});

it("strictly enforces declared tool names when tools are provided and blocks placeholder tool_name", () => {
	const declared = [{ name: "bot", description: "bot", parameters: { type: "object" } }];
	const placeholder = parseToolCalls('<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>', declared);
	expect(placeholder.calls).toEqual([]);
	expect(placeholder.invalid).toBe(1);
	expect(placeholder.undeclaredTools).toEqual(["tool_name"]);
	expect(() =>
		validateToolFrame(placeholder, '<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>'),
	).toThrow(/invalid_pi_tool: undeclared tool\(s\): tool_name/);

	const undeclared = parseToolCalls(
		'<pi_tool>{"name":"mcp__biocontext__search","arguments":{"query":"BRCA1"}}</pi_tool>',
		declared,
	);
	expect(undeclared.calls).toEqual([]);
	expect(undeclared.undeclaredTools).toEqual(["mcp__biocontext__search"]);

	const ok = parseToolCalls('<pi_tool>{"name":"bot","arguments":{"id":"1"}}</pi_tool>', declared);
	expect(ok.calls).toEqual([{ name: "bot", arguments: { id: "1" } }]);
	expect(ok.undeclaredTools).toEqual([]);

	const bad = parseToolCalls('<pi_tool>{"name":"bad tool name!","arguments":{}}</pi_tool>', []);
	expect(bad.calls).toEqual([]);
	expect(bad.invalid).toBe(1);
});

it("distinguishes truncated <pi_tool> output from malformed <pi_tool> JSON", () => {
	const unclosedTag = parseToolCalls(
		'<pi_tool>{"name":"write","arguments":{"path":"a.md","content":"cut',
		[],
	);
	expect(unclosedTag.calls).toEqual([]);
	expect(unclosedTag.truncated).toBe(true);

	const unclosedJson = parseToolCalls('<pi_tool>{"name":"write","arguments":{"a":"1"</pi_tool>', []);
	expect(unclosedJson.truncated).toBe(true);

	const malformed = parseToolCalls("<pi_tool>{broken}</pi_tool>", []);
	expect(malformed.truncated).toBe(false);
	expect(malformed.invalid).toBe(1);

	expect(diagnostic("Error: truncated_pi_tool: <pi_tool>...")).toBe(
		"Antigravity 单次工具调用内容过长被截断，请发「继续」让助手分段写入。",
	);
	expect(diagnostic("Error: invalid_pi_tool: <pi_tool>...")).toBe(
		"Antigravity 返回的工具调用格式异常，请点重试或发「继续」恢复。",
	);
});

it("recovers complete JSON tool calls when </pi_tool> is omitted or misspelled", () => {
	const omitted = parseToolCalls('<pi_tool>{"name":"bash","arguments":{"command":"ls -la"}}', []);
	expect(omitted).toMatchObject({
		calls: [{ name: "bash", arguments: { command: "ls -la" } }],
		invalid: 0,
		prose: "",
		truncated: false,
	});

	const misspelled = parseToolCalls(
		String.raw`<pi_tool>{"name":"write","arguments":{"path":"a.md","content":"$p=8.47\\times 10^{-16}$ and \\alpha"}}</tool>`,
		[],
	);
	expect(misspelled.invalid).toBe(0);
	expect(misspelled.truncated).toBe(false);
	expect(misspelled.prose).toBe("");
	expect(misspelled.calls).toEqual([
		{
			name: "write",
			arguments: { path: "a.md", content: String.raw`$p=8.47\times 10^{-16}$ and \alpha` },
		},
	]);

	const rawLatexMisspelled = parseToolCalls(
		String.raw`<pi_tool>{"name":"write","arguments":{"path":"a.md","content":"$p=8.47\times 10^{-16}$ and \alpha"}}</pi_tools>`,
		[],
	);
	expect(rawLatexMisspelled.invalid).toBe(0);
	expect(rawLatexMisspelled.truncated).toBe(false);
	expect(rawLatexMisspelled.prose).toBe("");
	expect(rawLatexMisspelled.calls).toHaveLength(1);
});

it("recovers consecutive unclosed calls and preserves leading prose", () => {
	const multi = parseToolCalls(
		'<pi_tool>{"name":"read","arguments":{"path":"a"}}\n<pi_tool>{"name":"read","arguments":{"path":"b"}}',
		[],
	);
	expect(multi).toMatchObject({
		calls: [
			{ name: "read", arguments: { path: "a" } },
			{ name: "read", arguments: { path: "b" } },
		],
		invalid: 0,
		prose: "",
		truncated: false,
	});

	const withProse = parseToolCalls(
		'Let me check the files first.\n<pi_tool>{"name":"read","arguments":{"path":"a.ts"}}',
		[],
	);
	expect(withProse).toMatchObject({
		calls: [{ name: "read", arguments: { path: "a.ts" } }],
		invalid: 0,
		prose: "Let me check the files first.",
		truncated: false,
	});

	const fencedInner = parseToolCalls(
		'<pi_tool>\n```json\n{"name":"bash","arguments":{"command":"pwd"}}\n```',
		[],
	);
	expect(fencedInner).toMatchObject({
		calls: [{ name: "bash", arguments: { command: "pwd" } }],
		invalid: 0,
		prose: "",
		truncated: false,
	});
});

it("classifies truly truncated JSON as truncated and structurally invalid unclosed JSON as invalid", () => {
	const truncated = parseToolCalls(
		'<pi_tool>{"name":"write","arguments":{"path":"a.md","content":"very long text...',
		[],
	);
	expect(truncated.calls).toEqual([]);
	expect(truncated.truncated).toBe(true);

	const invalidShape = parseToolCalls('<pi_tool>{"arguments":"not-an-object"}', []);
	expect(invalidShape.calls).toEqual([]);
	expect(invalidShape.invalid).toBe(1);
	expect(invalidShape.truncated).toBe(false);

	expect(extractBalancedJsonObject('  ```json\n{"a":1}\n```', 0)).toMatchObject({
		json: '{"a":1}',
		unclosed: false,
	});
	expect(extractBalancedJsonObject('{"a":"unclosed', 0)).toMatchObject({ unclosed: true });
});

it("strips leading </pi_tool> protocol stutter while leaving normal prose untouched", () => {
	const stutter =
		"×</pi_tool> Wait: oops, don't put ×! </pi_tool> ... emit ONLY ``! 当前核心计算管线已完成分析。";
	expect(stripProtocolStutter(stutter)).toBe("当前核心计算管线已完成分析。");

	const singleTagStutter = "</pi_tool> Wait: oops, emit ONLY ``!\n\n当前核心计算管线已完成分析。";
	expect(stripProtocolStutter(singleTagStutter)).toBe("当前核心计算管线已完成分析。");

	const normal = "当前核心计算管线已完成分析，无需调用工具。";
	expect(stripProtocolStutter(normal)).toBe(normal);

	const proseMention = "Explain </pi_tool> tag usage in docs.";
	expect(stripProtocolStutter(proseMention)).toBe(proseMention);

	expect(flushLimit("×</p", 0)).toBe(0);
	expect(flushLimit("×</pi_tool> Wait: oops", 0)).toBe(0);
	expect(flushLimit("当前核心计算", 0)).toBe("当前核心计算".length);
});

it("strips trailing JSON + </pi_tool> protocol residue while preserving leading prose", () => {
	const trailing = parseToolCalls(
		'<pi_tool>{"name":"codemode","arguments":{"code":"1+1"}}],"name_unused":"x"}}</pi_tool>',
		[],
	);
	expect(trailing).toMatchObject({
		calls: [{ name: "codemode", arguments: { code: "1+1" } }],
		invalid: 0,
		prose: "",
		truncated: false,
	});

	const withLeadingProse = parseToolCalls(
		'I will check the directory first.\n<pi_tool>{"name":"codemode","arguments":{"code":"1+1"}}],"name_unused":"x"}}</pi_tool>',
		[],
	);
	expect(withLeadingProse).toMatchObject({
		calls: [{ name: "codemode", arguments: { code: "1+1" } }],
		invalid: 0,
		prose: "I will check the directory first.",
		truncated: false,
	});

	const doubleClosed = parseToolCalls(
		'I will check the directory first.\n<pi_tool>{"name":"codemode","arguments":{"code":"1+1"}}</pi_tool>],"name_unused":"x"}}</pi_tool>',
		[],
	);
	expect(doubleClosed).toMatchObject({
		calls: [{ name: "codemode", arguments: { code: "1+1" } }],
		invalid: 0,
		prose: "I will check the directory first.",
		truncated: false,
	});
});

it("strips leading broken JSON + <pi_tool> self-correction draft [1298] and holds back streaming", () => {
	const leadingDraft =
		'],"name":"codemode"}\n```\nWait—oops! I almost emitted extra text outside `<pi_tool>`. Remember: return ONLY ``. Let\'s emit it cleanly.\n';
	const raw = `${leadingDraft}<pi_tool>{"name":"codemode","arguments":{"code":"return 42;"}}</pi_tool>`;

	expect(flushLimit('],"name":"codemode"}\n', 0)).toBe(0);
	expect(flushLimit(leadingDraft, 0)).toBe(0);
	expect(
		flushLimit(
			`${leadingDraft}<pi_tool>{"name":"codemode","arguments":{"code":"${"x".repeat(300)}"}}</pi_tool>`,
			0,
		),
	).toBe(0);
	expect(flushLimit("}, oops", 0)).toBe(0);
	expect(flushLimit(", wait", 0)).toBe(0);
	expect(flushLimit("×", 0)).toBe(0);

	const parsed = parseToolCalls(raw, []);
	expect(parsed).toMatchObject({
		calls: [{ name: "codemode", arguments: { code: "return 42;" } }],
		invalid: 0,
		prose: "",
		truncated: false,
	});

	const noTagDraft =
		'],"name":"codemode"}\n```\nWait—oops! Let\'s emit the tool cleanly.\n<pi_tool>{"name":"codemode","arguments":{"code":"1+1"}}</pi_tool>';
	expect(parseToolCalls(noTagDraft, [])).toMatchObject({
		calls: [{ name: "codemode", arguments: { code: "1+1" } }],
		invalid: 0,
		prose: "",
		truncated: false,
	});
});

it("deduplicates same-frame duplicate calls with protocol stutter while keeping distinct parallel calls and catching trailing truncation", () => {
	const tools = [
		{ name: "bash", description: "bash", parameters: { type: "object" } },
		{ name: "edit", description: "edit", parameters: { type: "object" } },
		{ name: "codemode", description: "codemode", parameters: { type: "object" } },
		{ name: "read", description: "read", parameters: { type: "object" } },
	];
	// 4 real-session duplicate patterns: M1096 bash, M1104 edit, M1112 codemode, M1299 codemode + tool_name + codemode
	const cases = [
		'<pi_tool>{"name":"bash","arguments":{"command":"python3 run.py","timeout":60}}</pi_tool></pi_tool> Wait: oops, emit ONLY!\n<pi_tool>{"name":"bash","arguments":{"timeout":60,"command":"python3 run.py"}}</pi_tool>',
		'<pi_tool>{"name":"edit","arguments":{"path":"a.py","oldText":"x","newText":"y"}}</pi_tool>\nOops, let me re-emit cleanly:\n<pi_tool>{"name":"edit","arguments":{"newText":"y","oldText":"x","path":"a.py"}}</pi_tool>',
		'<pi_tool>{"name":"codemode","arguments":{"code":"return 1;"}}</pi_tool></pi_tool> Scratch that!\n<pi_tool>{"name":"codemode","arguments":{"code":"return 1;"}}</pi_tool>',
		'<pi_tool>{"name":"codemode","arguments":{"code":"return 2;"}}</pi_tool>\n<pi_tool>{"name":"tool_name","arguments":{}}</pi_tool>\n<pi_tool>{"name":"codemode","arguments":{"code":"return 2;"}}</pi_tool>',
	];
	for (const raw of cases) {
		const parsed = parseToolCalls(raw, tools);
		const validated = validateToolFrame(parsed, raw);
		expect(validated.calls).toHaveLength(1);
		expect(validated.deduplicatedCount).toBe(1);
	}

	// Distinct parallel calls are preserved
	const parallel =
		'<pi_tool>{"name":"read","arguments":{"path":"a.ts"}}</pi_tool>\n<pi_tool>{"name":"read","arguments":{"path":"b.ts"}}</pi_tool>';
	expect(validateToolFrame(parseToolCalls(parallel, tools), parallel).calls).toHaveLength(2);

	// Valid block followed by an unclosed truncated block must be rejected as truncated
	const validThenTruncated =
		'<pi_tool>{"name":"read","arguments":{"path":"a.ts"}}</pi_tool>\n<pi_tool>{"name":"edit","arguments":{"path":"b.ts","newText":"cut';
	const parsedMixed = parseToolCalls(validThenTruncated, tools);
	expect(parsedMixed.truncated).toBe(true);
	expect(() => validateToolFrame(parsedMixed, validThenTruncated)).toThrow(/truncated_pi_tool/);
});

it("avoids cacheRead double-counting in active context estimation and preserves structured RPC diagnostics", () => {
	// M148-like cumulative cacheRead where totalTokens == input + output
	const cumulative = estimateActiveContextTokens({
		input: 150_000,
		output: 21_905,
		cacheRead: 2_952_698,
		totalTokens: 171_905,
	});
	expect(cumulative).toEqual({ tokens: 150_000, basis: "input_inclusive" });

	// Overlapping input + cacheRead where neither alone exceeds 320K
	const overlapping = estimateActiveContextTokens({
		input: 180_000,
		output: 100,
		cacheRead: 200_000,
		totalTokens: 380_100,
	});
	expect(overlapping).toEqual({ tokens: 200_000, basis: "max_input_cache" });

	const baseState = {
		lastInstructionsHash: undefined,
		lastToolsHash: undefined,
		lastMessageCount: 5,
		lastTotalTokens: overlapping.tokens,
		lastToolCount: 10,
	};
	expect(evaluateAcpRotation(baseState, 6, 10)).toEqual({ rotate: false });
	expect(evaluateAcpRotation({ ...baseState, lastTotalTokens: 330_000 }, 6, 10)).toEqual({
		rotate: true,
		reason: "context_tokens",
	});
	expect(evaluateAcpRotation(baseState, 3, 10)).toEqual({ rotate: true, reason: "compaction" });
	expect(evaluateAcpRotation(baseState, 6, 2)).toEqual({ rotate: true, reason: "tools_changed" });

	const rpcErr = new AgyDiagnosticError("backend unavailable", {
		stage: "prompt",
		kind: "rpc",
		rpcCode: -32001,
		retryable: true,
	});
	const diag = diagnostic(rpcErr);
	expect(diag).toContain("stage=prompt");
	expect(diag).toContain("kind=rpc");
	expect(diag).toContain("code=-32001");
	expect(diag).toContain("retryable=true");
});
