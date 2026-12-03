import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";

/** User interaction through a real Pi extension context (the native adapter's ports). */
export const contextUi = {
	hasUI: (ctx: { ui?: Partial<Pick<ExtensionUIContext, "select" | "confirm">> }) =>
		!!(ctx.ui?.select || ctx.ui?.confirm),
	select: (
		ctx: { ui: Pick<ExtensionUIContext, "select"> },
		text: string,
		options: string[],
		signal?: AbortSignal,
	) => ctx.ui.select(text, options, { signal }),
	confirm: (
		ctx: { ui: Pick<ExtensionUIContext, "confirm"> },
		title: string,
		message: string,
		signal?: AbortSignal,
	) => ctx.ui.confirm(title, message, { signal }),
	input: (
		ctx: { ui: Pick<ExtensionUIContext, "input"> },
		title: string,
		placeholder?: string,
		signal?: AbortSignal,
	) => ctx.ui.input(title, placeholder, { signal }),
	idle: (ctx: Partial<Pick<ExtensionContext, "isIdle">>) => !ctx.isIdle || ctx.isIdle(),
};
