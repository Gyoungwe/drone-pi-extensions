// Test adapter: the former `./host` composition over the library DiscoveryService (dist/lib.mjs).
import { isAbsolute } from "node:path";
import { DiscoveryService } from "../dist/lib.mjs";

function create(input) {
	if (
		!input ||
		typeof input.projectId !== "string" ||
		typeof input.projectRoot !== "string" ||
		!isAbsolute(input.projectRoot)
	)
		throw new Error("Discovery requires a project identity and absolute project root");
	if (!input.services) throw new Error("Discovery requires host-owned services");
	const service = new DiscoveryService(input);
	return {
		contractVersion: 1,
		status: async () => ({
			contractVersion: 1,
			projectId: input.projectId,
			provider: "pi-discovery",
			readOnly: false,
			legacyJournal: await input.services.legacyJournal(),
		}),
		init: () => service.init(),
		dispose: () => service.dispose(),
		getCapabilities: (value) => service.getCapabilities(value.language),
		listKernelSessions: () => service.listKernelSessions(),
		getKernelSession: (value) => service.getKernelSession(value.sessionId),
		createKernelSession: (value) => service.createKernelSession(value),
		executeKernel: (value) => {
			const request = value;
			return service.executeKernel(request.sessionId, request.code);
		},
		exportKernel: (value) => service.exportKernel(value.sessionId),
		closeKernelSession: (value) => service.closeKernelSession(value.sessionId),
		recordDiscovery: (value) => service.recordDiscovery(value),
		listCriticReviews: () => service.listCriticReviews(),
		listMultipathAssessments: () => service.listMultipathAssessments(),
		listExplorationPlans: () => service.listExplorationPlans(),
		listEvaluations: () => service.listEvaluations(),
		createExplorationPlan: (value) => service.createExplorationPlan(value),
		runCritic: (value) => service.runCritic(value),
		runMultipath: (value) => {
			const { plan, executor } = value;
			return service.runMultipath(plan, executor);
		},
		runEvaluation: (value) => {
			const { cases, evaluator, options } = value;
			return service.runEvaluation(cases, evaluator, options);
		},
		listBaselines: () => service.listBaselines(),
		putBaseline: (value) => service.putBaseline(value),
	};
}
export const discoveryHostLoader = {
	contractVersion: 1,
	create,
	load() {
		throw new Error("Discovery requires host-owned services");
	},
};
