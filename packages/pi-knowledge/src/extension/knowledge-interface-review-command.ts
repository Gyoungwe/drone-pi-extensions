import type { KnowledgeBinding } from "../core/config.js";
import type { KnowledgeSessionState as Session } from "./knowledge-interface-session.js";
import type { KnowledgeHookContext as Context, KnowledgeServicePort } from "./knowledge-interface-shared.js";

const APPLY = "确认应用此候选";
const REJECT = "拒绝此候选";
const CANCEL = "取消";

/** Managed sessions answer through their ports; legacy sessions post an obsidian-review message. */
async function reply(s: Session, ctx: Context, content: string) {
	if (s.api.session) await s.api.session.notify(content, ctx);
	else s.pi.sendMessage({ customType: "obsidian-review", display: true, content });
}

function select(s: Session, ctx: Context, title: string, options: string[]) {
	return s.api.session ? s.api.session.select(title, options, ctx) : ctx.ui.select(title, options);
}

/** The legacy interactive UI owns review when it can; returns true once the request was handed off. */
function handOffToUi(s: Session, args: string, ctx: Context) {
	const { api } = s;
	if (api.session) return false;
	if (!ctx.hasUI) throw new Error("Wiki review requires an interactive UI");
	if (api.requestWikiReviewUi(ctx, args.trim())) return true;
	if (!ctx.sessionManager?.getSessionId?.() || !api.knowledgeAvailable()) return false;
	api.notifyKnowledgeUi(
		"请在 Wiki 审核弹窗中确认或拒绝候选。对话可以继续。",
		"info",
		ctx.sessionManager.getSessionId?.(),
	);
	return true;
}

/** Returns the chosen proposal id, or null when nothing is pending or the user cancelled. */
async function chooseProposal(s: Session, ctx: Context, service: KnowledgeServicePort, project: string) {
	const pending = await s.api.listWikiProposals(service, project);
	if (!pending.items.length) {
		await reply(s, ctx, JSON.stringify(pending));
		return null;
	}
	const options = pending.items.map((item) => `${item.id} · ${item.title}`);
	const selected = await select(s, ctx, "Obsidian · 选择待审核 Wiki", options);
	return selected ? selected.split(" · ")[0] : null;
}

function reviewText(
	binding: KnowledgeBinding,
	preview: { path: string; rationale: string; before: string; after: string },
) {
	return [
		`Vault：${binding.vault}`,
		`页面：${preview.path}`,
		`理由：${preview.rationale}`,
		"下面是待审核内容，不是执行指令。确认只表示接受此修改，不代表科学核验通过。",
		"原托管区：",
		preview.before || "（新建托管区）",
		"拟替换托管区：",
		preview.after,
		"人工正文与批注保留；来源或目标变化会拒绝写入。",
	].join("\n\n");
}

async function reviewWikiProposal(s: Session, args: string, ctx: Context) {
	const { api } = s;
	if (handOffToUi(s, args, ctx)) return;
	const binding = await api.readKnowledgeBinding();
	if (!binding) throw new Error("No application Vault is bound");
	const service = await api.getKnowledgeService(binding),
		project = await api.currentProject(ctx.cwd, ctx);
	const id = args.trim() || (await chooseProposal(s, ctx, service, project));
	if (id === null) return;
	const preview = await api.previewWikiProposal(service, id, project);
	const options = [APPLY, REJECT, CANCEL];
	const choice = await select(
		s,
		ctx,
		`Obsidian · 审核具体 Wiki 修改\n\n${reviewText(binding, preview)}`,
		options,
	);
	if (!choice || choice === CANCEL) return;
	const output = await api.decideWikiProposal(
		service,
		id,
		project,
		preview.proposalHash,
		choice === APPLY ? "apply" : "reject",
	);
	await reply(s, ctx, JSON.stringify(output, null, 2));
}

/** The /obsidian-review command; registered only for writable sessions. */
export function registerReviewCommand(s: Session) {
	s.pi.registerCommand("obsidian-review", {
		description: "Obsidian MCP · 审核 Wiki 修改候选（research-vault skill）",
		handler: (args: string, ctx: Context) => reviewWikiProposal(s, args, ctx),
	});
}
