import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { type Caller, HANDLES } from "./native-root.js";

/** Workspace file port for run promotion: confined to the workspace, no symlinks, each mutation approved. */
type FileVersion = { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number };
interface FileRequest {
	readonly root: string;
	readonly path?: string;
	readonly from?: string;
	readonly to?: string;
	readonly entries?: readonly unknown[];
	readonly expectedHash?: string | null;
	readonly expectedVersion?: FileVersion;
}
export type Approve = (caller: Caller, title: string, detail: string) => Promise<void>;
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

async function confined(caller: Caller, path: string): Promise<string> {
	const workspace = caller.scope.workspaceDirectory;
	if (
		!path ||
		isAbsolute(path) ||
		path.includes("\\") ||
		path.split("/").some((part) => !part || part === "." || part === "..")
	)
		throw new Error("Inquiry promotion path must be workspace-relative");
	let current = workspace;
	for (const part of path.split("/")) {
		current = join(current, part);
		try {
			if ((await lstat(current)).isSymbolicLink())
				throw new Error("Inquiry promotion paths do not follow symlinks");
		} catch (error) {
			if (!missing(error)) throw error;
			break;
		}
	}
	const suffix = relative(workspace, join(workspace, path));
	if (isAbsolute(suffix) || suffix.startsWith(`..${sep}`))
		throw new Error("Inquiry promotion path escaped the workspace");
	return join(workspace, path);
}

async function version(path: string): Promise<FileVersion> {
	const value = await lstat(path);
	return { dev: value.dev, ino: value.ino, size: value.size, mtimeMs: value.mtimeMs, ctimeMs: value.ctimeMs };
}

async function stat(caller: Caller, path: string) {
	const target = await confined(caller, path),
		value = await lstat(target);
	const kind = value.isSymbolicLink()
		? "symlink"
		: value.isFile()
			? "file"
			: value.isDirectory()
				? "directory"
				: "other";
	return { kind, version: await version(target) };
}

async function readText(caller: Caller, path: string) {
	const target = await confined(caller, path),
		text = await readFile(target, "utf8");
	return { text, sha256: sha(text), bytes: Buffer.byteLength(text), version: await version(target) };
}

async function ensureDirectory(caller: Caller, path: string) {
	const target = await confined(caller, path);
	try {
		await mkdir(target, { mode: 0o755 });
		return { created: true };
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		const existing = await lstat(target);
		if (!existing.isDirectory() || existing.isSymbolicLink())
			throw new Error("Inquiry promotion parent is not a directory");
		return { created: false };
	}
}

async function move(caller: Caller, approve: Approve, input: FileRequest) {
	const source = await confined(caller, input.from ?? ""),
		target = await confined(caller, input.to ?? "");
	await approve(
		caller,
		"Promote Inquiry run file",
		`Move ${JSON.stringify(input.from)} to ${JSON.stringify(input.to)}`,
	);
	if (JSON.stringify(await version(source)) !== JSON.stringify(input.expectedVersion))
		throw new Error("Inquiry promotion source changed after review");
	try {
		await lstat(target);
		throw new Error(`Inquiry promotion target already exists: ${input.to}`);
	} catch (error) {
		if (!missing(error)) throw error;
	}
	await rename(source, target);
	return { moved: true, version: await version(target) };
}

async function writeIndex(caller: Caller, approve: Approve, input: FileRequest) {
	const target = await confined(caller, "results/index.json");
	const text = `${JSON.stringify(input.entries ?? [], null, 2)}\n`;
	await approve(
		caller,
		"Write Inquiry results index",
		`results/index.json\nExpected SHA: ${JSON.stringify(input.expectedHash ?? null)}\n${text}`,
	);
	let current: string | null = null;
	try {
		current = sha(await readFile(target, "utf8"));
	} catch (error) {
		if (!missing(error)) throw error;
	}
	if (current !== (input.expectedHash ?? null)) throw new Error("Inquiry results index changed after review");
	const temporary = join(caller.scope.workspaceDirectory, "results", `.index-${randomUUID()}.tmp`);
	try {
		await writeFile(temporary, text, { flag: "wx", mode: 0o644 });
		await rename(temporary, target);
	} finally {
		await rm(temporary, { force: true });
	}
	return { written: true, sha256: sha(text), bytes: Buffer.byteLength(text) };
}

export function filesPort(
	name: string,
	input: unknown,
	caller: Caller,
	approve: Approve,
): Promise<unknown> | undefined {
	if (!name.startsWith("files.")) return;
	const request = input as FileRequest;
	if (request.root !== HANDLES.files) throw new Error("Inquiry files root was not granted");
	if (name === "files.stat") return stat(caller, request.path ?? "");
	if (name === "files.readText") return readText(caller, request.path ?? "");
	if (name === "files.ensureDirectory") return ensureDirectory(caller, request.path ?? "");
	if (name === "files.move") return move(caller, approve, request);
	if (name === "files.writeIndex") return writeIndex(caller, approve, request);
}
