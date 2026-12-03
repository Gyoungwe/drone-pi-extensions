import { createHash } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, relative, resolve, sep } from "node:path";
import { textField } from "./zotero-write.js";

/**
 * Local PDF inspection for a Zotero attachment upload. The file handle is opened read-only, but
 * `open` can also write, so this lives in its own module: the read-only entry must never bundle
 * it (docs/PI-EXTENSION-CONVENTIONS.md §5, checked by scripts/build.mjs).
 */

const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

export interface LocalPdf {
	path: string;
	relativePath: string;
	filename: string;
	size: number;
	mtime: number;
	md5: string;
}

/** Local PDF to upload: must live inside the project, be a real PDF and at most 100 MB. */
export async function inspectLocalPdf(cwd: string, rawPath: unknown): Promise<LocalPdf | null> {
	const path = textField(rawPath, 1000, "local_file");
	if (!path) return null;
	const root = await realpath(cwd);
	const full = await realpath(isAbsolute(path) ? path : resolve(root, path));
	const rel = relative(root, full);
	if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
		throw new Error("local_file must be inside the current project");
	const info = await stat(full);
	if (!info.isFile()) throw new Error("local_file is not a file");
	if (info.size > MAX_UPLOAD_BYTES) throw new Error("local_file is larger than 100 MB");
	const handle = await open(full, "r");
	const hash = createHash("md5");
	const head = Buffer.alloc(5);
	try {
		await handle.read(head, 0, 5, 0);
		const stream = handle.createReadStream({ autoClose: false, start: 0 });
		for await (const chunk of stream) hash.update(chunk as Buffer);
	} finally {
		await handle.close();
	}
	if (head.toString("latin1") !== "%PDF-") throw new Error("local_file is not a PDF");
	return {
		path: full,
		relativePath: rel.split(sep).join("/"),
		filename: basename(full),
		size: info.size,
		mtime: Math.round(info.mtimeMs),
		md5: hash.digest("hex"),
	};
}

/** Reads a whole local file for upload; read-only, but again a handle API. */
export async function readLocalFile(path: string): Promise<Buffer> {
	const handle = await open(path, "r");
	try {
		return await handle.readFile();
	} finally {
		await handle.close();
	}
}
