import { expect, it } from "vitest";
import { diagnostic } from "../src/agy-stream.js";
import { parseToolCalls, parseToolJson, repairToolJsonString } from "../src/agy-tool-parse.js";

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

it("allows valid undeclared tool names for Pi runtime self-recovery and rejects invalid names", () => {
	const ok = parseToolCalls(
		'<pi_tool>{"name":"mcp__biocontext__search","arguments":{"query":"BRCA1"}}</pi_tool>',
		[{ name: "bot", description: "bot", parameters: { type: "object" } }],
	);
	expect(ok.calls).toEqual([{ name: "mcp__biocontext__search", arguments: { query: "BRCA1" } }]);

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
