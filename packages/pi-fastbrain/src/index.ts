import { type ExtensionAPI, getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openConfig } from "./config.js";
import { listen } from "./decisions/feedback.js";
import { isObj } from "./decisions/parser.js";
import { isDecisionQuestionId } from "./decisions/questions.js";
import { createTeacherRunner } from "./decisions/teacher-runner-factory.js";
import { listenVault } from "./decisions/vault-hook.js";
import { registerClassifier } from "./provider.js";
import { openService } from "./service.js";

export {
	type CalibrationComparison,
	type CalibrationReport,
	type CalibrationSample,
	compareCalibrationReports,
} from "./decisions/calibration.js";
export {
	applyEmbeddingRolePrefix,
	createLocalEmbeddingService,
	LOCAL_EMBED_ALIAS,
	LOCAL_EMBED_DEFAULT_MODEL_ID,
	type LocalEmbeddingResult,
	type LocalEmbeddingRole,
	type LocalEmbeddingService,
	type LocalEmbeddingServiceOptions,
	type LocalEmbeddingStatusView,
	type LocalEmbedModelManifest,
	type LocalEmbedRunner,
	type LocalEmbedTextsOptions,
	resolveLocalEmbedManifest,
} from "./service.js";

export default function fastbrain(pi: ExtensionAPI) {
	let active: Parameters<ModelRuntime["completeSimple"]>[0] | undefined;
	let teacher: Promise<ModelRuntime> | undefined;
	const {
		decisionModel: point,
		localLaya,
		localEmbedding,
	} = openService(
		getAgentDir,
		createTeacherRunner({
			getActiveModel: () => active,
			getModelRuntime: () => (teacher ??= ModelRuntime.create()),
		}),
	);
	const classifier = registerClassifier(pi, getAgentDir, localLaya);
	let detach: (() => void) | undefined;
	const refresh = async (ctx: import("@earendil-works/pi-coding-agent").ExtensionContext) => {
		await classifier.refresh();
		detach?.();
		detach = classifier.enabled() ? listenVault(pi, ctx) : undefined;
	};
	pi.on("session_start", (_, ctx) => refresh(ctx));
	const off = listen(pi.events, point, classifier.enabled);
	const stop = pi.events.on("pi-fastbrain:decide/v1", (raw) => {
		if (
			!isObj(raw) ||
			typeof raw.question !== "string" ||
			!isDecisionQuestionId(raw.question) ||
			!isObj(raw.input) ||
			typeof raw.answer !== "function"
		)
			return;
		raw.answer(point.decide({ question: raw.question, input: raw.input }));
	});
	pi.on("before_agent_start", async (_e, ctx) => {
		active = ctx.model;
		await refresh(ctx);
	});
	registerCommand(pi, localLaya, classifier.refresh);
	pi.on("session_shutdown", async () => {
		detach?.();
		classifier.stop();
		stop();
		off();
		await Promise.allSettled([localLaya.dispose(), localEmbedding.dispose()]);
	});
}

function registerCommand(
	pi: ExtensionAPI,
	localLaya: ReturnType<typeof openService>["localLaya"],
	refresh: () => Promise<void>,
) {
	const cfg = openConfig(getAgentDir);
	pi.registerCommand("fastbrain", {
		description: "Select local, jev or off",
		handler: async (_, ctx) => {
			const mode = await ctx.ui.select("Task assistance", ["off", "local", "jev"]);
			if (!mode) return;
			if (mode === "local" && !(await localLaya.getStatus()).installed) {
				if (
					!(await ctx.ui.confirm(
						"Install Laya ONNX?",
						"Download drone-laya-zh-en-v1 and ORT 1.31.1 and verify SHA-256?",
					))
				)
					return;
				if (!(await localLaya.install()).installed) {
					ctx.ui.notify("Laya installation failed", "error");
					return;
				}
			}
			if (mode === "jev" && !(await cfg.read()).keySet) {
				ctx.ui.notify("Set a Jev key through pi-fastbrain/config first", "warning");
				return;
			}
			if (mode === "off" || mode === "local" || mode === "jev")
				await cfg.setMode(mode === "off" ? null : mode);
			await refresh();
		},
	});
}
