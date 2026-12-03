/** Write APIs the read-only entry must not reach (T732 review); `open` stays allowed for O_RDONLY reads. */
const WRITE_API =
	/^(?:writeFile|write|writev|rename|rm|mkdir|mkdtemp|appendFile|copyFile|cp|truncate|ftruncate|createWriteStream|chmod|chown|lchown|utimes|lutimes|futimes|unlink|rmdir|link|symlink|spawn|exec|execFile|fork)(?:Sync)?$/u;
const MODULE = String.raw`["'](?:node:)?(?:fs|fs\/promises|child_process|sqlite)["']`;
const NAMED = new RegExp(String.raw`import\s*(type\s*)?\{([^}]*)\}\s*from\s*${MODULE}`, "gu");
/** Namespace, default, side-effect, dynamic and require forms hide which API is used, so they are refused. */
const OPAQUE = new RegExp(
	String.raw`import\s+(?!type\b)[\w$]+\s*(?:,\s*\{[^}]*\})?\s*from\s*${MODULE}|import\s*\*\s*as\s+[\w$]+\s*from\s*${MODULE}|import\s*${MODULE}|import\s*\(\s*${MODULE}|require\s*\(\s*${MODULE}`,
	"gu",
);

/** The write-capable fs/child_process/sqlite imports in one source file's text. */
export function writeApiUses(text) {
	const uses = [];
	for (const match of text.matchAll(NAMED)) {
		if (match[1]) continue;
		for (const raw of match[2].split(",")) {
			const name = raw.trim().split(/\s+as\s+/u)[0];
			if (name && !name.startsWith("type ") && (WRITE_API.test(name) || /sqlite/u.test(match[0])))
				uses.push(name);
		}
	}
	for (const match of text.matchAll(OPAQUE)) uses.push(match[0].replace(/\s+/gu, " "));
	return uses;
}
