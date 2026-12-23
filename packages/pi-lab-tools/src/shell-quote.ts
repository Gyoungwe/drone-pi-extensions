/**
 * POSIX single-quote escaping for shell arguments.
 *
 * Wraps the value in single quotes and replaces embedded single quotes with `'\''`.
 */
export function shellQuote(value: string): string {
	return `'${value.replaceAll("'", `'\\''`)}'`;
}
