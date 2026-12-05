/**
 * Minimal zero-dependency YAML frontmatter parser for `agents/*.md`.
 * Supports scalars, flow arrays/objects (`[a, b]`, `{ k: v }`), block lists, and nested maps.
 */

function stripInlineComment(value: string): string {
	let inSingle = false;
	let inDouble = false;
	for (let i = 0; i < value.length; i += 1) {
		const ch = value[i];
		if (ch === "'" && !inDouble) inSingle = !inSingle;
		else if (ch === '"' && !inSingle) inDouble = !inDouble;
		else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/u.test(value[i - 1]))) {
			return value.slice(0, i).trim();
		}
	}
	return value.trim();
}

function splitFlowItems(inner: string): string[] {
	const items: string[] = [];
	let current = "";
	let depth = 0;
	let quote: string | undefined;
	for (let i = 0; i < inner.length; i += 1) {
		const ch = inner[i];
		if (quote) {
			current += ch;
			if (ch === quote && inner[i - 1] !== "\\") quote = undefined;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
			current += ch;
		} else if (ch === "[" || ch === "{") {
			depth += 1;
			current += ch;
		} else if (ch === "]" || ch === "}") {
			depth -= 1;
			current += ch;
		} else if (ch === "," && depth === 0) {
			if (current.trim()) items.push(current.trim());
			current = "";
		} else {
			current += ch;
		}
	}
	if (current.trim()) items.push(current.trim());
	return items;
}

export function parseYamlScalar(raw: string): unknown {
	const trimmed = stripInlineComment(raw);
	if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
	if (trimmed === "true") return true;
	if (trimmed === "false") return false;
	if (/^-?\d+(?:\.\d+)?$/u.test(trimmed)) return Number(trimmed);
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1);
	}
	if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
		const inner = trimmed.slice(1, -1).trim();
		return inner ? splitFlowItems(inner).map((item) => parseYamlScalar(item)) : [];
	}
	if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
		const inner = trimmed.slice(1, -1).trim();
		const obj: Record<string, unknown> = {};
		if (!inner) return obj;
		for (const part of splitFlowItems(inner)) {
			const colon = part.indexOf(":");
			if (colon < 0) continue;
			const key = String(parseYamlScalar(part.slice(0, colon))).trim();
			obj[key] = parseYamlScalar(part.slice(colon + 1));
		}
		return obj;
	}
	return trimmed;
}

function parseBlockValue(
	lines: string[],
	startIndex: number,
	parentIndent: number,
): { value: unknown; nextIndex: number } {
	let idx = startIndex;
	while (idx < lines.length && (lines[idx].trim() === "" || lines[idx].trim().startsWith("#"))) idx += 1;
	if (idx >= lines.length) return { value: "", nextIndex: idx };
	const firstIndent = lines[idx].search(/\S/u);
	if (firstIndent <= parentIndent) return { value: "", nextIndex: idx };

	if (lines[idx].trim().startsWith("- ")) {
		const arr: unknown[] = [];
		while (idx < lines.length) {
			const trimmed = lines[idx].trim();
			if (trimmed === "" || trimmed.startsWith("#")) {
				idx += 1;
				continue;
			}
			const indent = lines[idx].search(/\S/u);
			if (indent < firstIndent) break;
			if (!trimmed.startsWith("- ")) break;
			const rest = trimmed.slice(2).trim();
			const colon = rest.indexOf(":");
			if (colon > 0 && !rest.startsWith('"') && !rest.startsWith("'")) {
				const itemObj: Record<string, unknown> = {};
				itemObj[rest.slice(0, colon).trim()] = parseYamlScalar(rest.slice(colon + 1));
				idx += 1;
				while (idx < lines.length) {
					const subTrim = lines[idx].trim();
					if (subTrim === "" || subTrim.startsWith("#")) {
						idx += 1;
						continue;
					}
					const subIndent = lines[idx].search(/\S/u);
					if (subIndent <= indent) break;
					const subColon = subTrim.indexOf(":");
					if (subColon > 0)
						itemObj[subTrim.slice(0, subColon).trim()] = parseYamlScalar(subTrim.slice(subColon + 1));
					idx += 1;
				}
				arr.push(itemObj);
			} else {
				arr.push(parseYamlScalar(rest));
				idx += 1;
			}
		}
		return { value: arr, nextIndex: idx };
	}

	const map: Record<string, unknown> = {};
	while (idx < lines.length) {
		const trimmed = lines[idx].trim();
		if (trimmed === "" || trimmed.startsWith("#")) {
			idx += 1;
			continue;
		}
		const indent = lines[idx].search(/\S/u);
		if (indent < firstIndent) break;
		const colon = trimmed.indexOf(":");
		if (colon > 0) map[trimmed.slice(0, colon).trim()] = parseYamlScalar(trimmed.slice(colon + 1));
		idx += 1;
	}
	return { value: map, nextIndex: idx };
}

export function parseFrontmatterYaml(yamlBlock: string): Record<string, unknown> {
	const lines = yamlBlock.replaceAll("\r\n", "\n").split("\n");
	const result: Record<string, unknown> = {};
	let idx = 0;
	while (idx < lines.length) {
		const line = lines[idx];
		const trimmed = line.trim();
		if (trimmed === "" || trimmed.startsWith("#")) {
			idx += 1;
			continue;
		}
		const indent = line.search(/\S/u);
		const colon = trimmed.indexOf(":");
		if (colon < 0) {
			idx += 1;
			continue;
		}
		const key = trimmed.slice(0, colon).trim();
		const rest = stripInlineComment(trimmed.slice(colon + 1));
		if (rest.length > 0) {
			result[key] = parseYamlScalar(rest);
			idx += 1;
		} else {
			const block = parseBlockValue(lines, idx + 1, indent);
			result[key] = block.value;
			idx = block.nextIndex;
		}
	}
	return result;
}
