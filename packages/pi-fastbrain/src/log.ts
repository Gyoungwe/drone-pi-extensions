/** Never forward payloads or parse errors from credential reads. */
export function createLogger(scope: string) {
	return {
		warn: (message: string, ..._context: unknown[]) => console.warn(scope, message),
		debug: (..._context: unknown[]) => undefined,
	};
}
