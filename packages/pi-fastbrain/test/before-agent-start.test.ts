import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const decideMock = vi.fn();
const refreshMock = vi.fn(async () => undefined);
const enabledMock = vi.fn(() => true);
const stopMock = vi.fn();
const disposeMock = vi.fn(async () => undefined);

vi.mock("../src/service.js", () => ({
	openService: () => ({
		decisionModel: { decide: decideMock },
		localLaya: {
			getStatus: vi.fn(async () => ({ installed: false })),
			install: vi.fn(async () => ({ installed: false })),
			dispose: disposeMock,
		},
		screen: vi.fn(),
	}),
}));

vi.mock("../src/provider.js", () => ({
	registerClassifier: () => ({
		refresh: refreshMock,
		enabled: enabledMock,
		stop: stopMock,
	}),
}));

vi.mock("../src/decisions/vault-hook.js", () => ({
	listenVault: () => () => undefined,
}));

vi.mock("../src/decisions/feedback.js", () => ({
	listen: () => () => undefined,
}));

const { default: fastbrain } = await import("../src/index.js");

function makeFakePi() {
	const handlers = new Map<string, ((event: unknown, ctx: ExtensionContext) => unknown)[]>();
	const pi = {
		on(event: string, fn: (event: unknown, ctx: ExtensionContext) => unknown) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
		events: { on: () => () => undefined, emit: () => undefined },
		registerCommand: () => undefined,
	} as unknown as ExtensionAPI;
	return { pi, handlers };
}

describe("pi-fastbrain before_agent_start without duplicate routing", () => {
	beforeEach(() => {
		decideMock.mockReset();
		refreshMock.mockClear();
		enabledMock.mockReturnValue(true);
	});

	it("refreshes classifier state without dispatching duplicate bot-dispatch.v1 routing", async () => {
		const { pi, handlers } = makeFakePi();
		fastbrain(pi);
		const [beforeStart] = handlers.get("before_agent_start") ?? [];
		expect(beforeStart).toBeTypeOf("function");

		const out = await beforeStart(
			{
				type: "before_agent_start",
				messageType: "user",
				prompt: "Search PubMed for BRCA1",
				systemPrompt: "BASE",
			},
			{ model: undefined } as unknown as ExtensionContext,
		);

		expect(out).toBeUndefined();
		expect(refreshMock).toHaveBeenCalledTimes(1);
		expect(decideMock).not.toHaveBeenCalled();
	});

	it("returns undefined for custom triggerTurn runs as well", async () => {
		const { pi, handlers } = makeFakePi();
		fastbrain(pi);
		const [beforeStart] = handlers.get("before_agent_start") ?? [];

		const customOut = await beforeStart(
			{
				type: "before_agent_start",
				messageType: "custom",
				message: { customType: "wake" },
				systemPrompt: "BASE",
			},
			{ model: undefined } as unknown as ExtensionContext,
		);
		expect(customOut).toBeUndefined();
		expect(refreshMock).toHaveBeenCalledTimes(1);
		expect(decideMock).not.toHaveBeenCalled();
	});
});
