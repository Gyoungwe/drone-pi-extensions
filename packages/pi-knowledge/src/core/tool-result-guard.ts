export interface ResearchToolResultContent {
	type?: string;
	text?: unknown;
}

export interface ResearchToolResultEvent {
	toolName?: unknown;
	content?: readonly ResearchToolResultContent[];
	details?: Record<string, unknown> | null;
	isError?: boolean;
}

/** Prevent binary PDF bytes and explicit failed receipts from masquerading as evidence. */
export function guardResearchToolResult(
	event: ResearchToolResultEvent,
):
	| { content: Array<{ type: "text"; text: string }>; isError: true; details: Record<string, unknown> }
	| { isError: true }
	| undefined {
	if (!["fetch_content", "webfetch", "research_archive_source"].includes(String(event.toolName))) return;
	const text = (event.content || [])
		.filter((block) => block.type === "text")
		.map((block) => String(block.text || ""))
		.join("\n");
	if (
		/(?:^|\n)%PDF-\d\.\d/.test(text.slice(0, 1800)) &&
		(text.includes("\u0000") || /(?:\uFFFD|\d+\s+\d+\s+obj|\nstream)/.test(text.slice(0, 6000)))
	)
		return {
			content: [
				{
					type: "text",
					text: "读取未完成：工具返回了 PDF 二进制，不是可读正文。请归档原 PDF 后使用已有的文本提取工具读取需要的页或段落；不要把这些字节当作证据，也不要重复把二进制送入上下文。",
				},
			],
			isError: true,
			details: { ...(event.details || {}), error: "binary-pdf-returned", contentGuard: "binary-pdf" },
		};
	const details = event.details;
	if (!event.isError && (details?.status === "failed" || (details?.error && details.successful === 0)))
		return { isError: true };
}
