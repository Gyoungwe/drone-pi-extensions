/** Write APIs the read-only entry must not reach (T732 review); `open` stays allowed for O_RDONLY reads. */
const WRITE_API =
	/^(?:writeFile|write|writev|rename|rm|mkdir|mkdtemp|appendFile|copyFile|cp|truncate|ftruncate|createWriteStream|chmod|chown|lchown|utimes|lutimes|futimes|unlink|rmdir|link|symlink|spawn|exec|execFile|fork)(?:Sync)?$/u;
/** Named imports that hand over a whole module (`fs.promises`, `default`), so every write API with it. */
const WHOLE_MODULE = new Set(["default", "promises"]);
const QUOTE = "[\"'`]";
const MODULE = `${QUOTE}(?:node:)?(?:fs|fs/promises|child_process|sqlite|module)${QUOTE}`;
/** Every import/export statement from a guarded module; the clause decides named vs opaque. */
const STATEMENT = new RegExp(String.raw`\b(?:import|export)\s*([^;]*?)\s*from\s*(${MODULE})`, "gu");
/**
 * Side-effect, dynamic and require forms of a guarded module, loaders whose specifier is not a
 * plain string (template or variable), and the global module getters all hide the API used.
 */
const OPAQUE = new RegExp(
	[
		String.raw`\bimport\s*${MODULE}`,
		String.raw`\bimport\s*\(\s*(?:${MODULE}|(?!["']))`,
		String.raw`(?<![.\w$])require\s*\(\s*(?:${MODULE}|(?!["']))`,
		String.raw`\b(?:getBuiltinModule|createRequire)\b|process\s*\.\s*binding\s*\(`,
	].join("|"),
	"gu",
);

/** Write-capable names in one `{ ... }` clause; comments and quoted (string) names are normalised. */
function namedWrites(clause, sqlite) {
	return clause
		.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "")
		.split(",")
		.map((raw) => raw.trim())
		.filter((raw) => raw && !/^type\s/u.test(raw))
		.map((raw) => raw.split(/\s+as\s+/u)[0].replace(/^["']|["']$/gu, ""))
		.filter((name) => sqlite || WRITE_API.test(name) || WHOLE_MODULE.has(name));
}

/** The write-capable fs/child_process/sqlite/module imports and loaders in one source file's text. */
export function writeApiUses(text) {
	const uses = [];
	for (const [statement, clause, module] of text.matchAll(STATEMENT)) {
		if (/^type\s+\S/u.test(clause)) continue;
		const named = /^\{([^}]*)\}$/u.exec(clause);
		if (named) uses.push(...namedWrites(named[1], module.includes("sqlite")));
		else uses.push(statement.replace(/\s+/gu, " "));
	}
	for (const match of text.matchAll(OPAQUE)) uses.push(match[0].replace(/\s+/gu, " "));
	return uses;
}
