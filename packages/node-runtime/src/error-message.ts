/** Format an unknown thrown value into a concise message string. */
export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
