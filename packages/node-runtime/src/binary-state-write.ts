import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, open, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
	type BinaryStateReadAccess,
	binarySnapshot,
	MAX_BINARY_BYTES,
	readBinaryStateFile,
} from "./binary-state-read.js";
import type { PluginBinaryStateWriteInput } from "./contracts.js";

export const MAX_BINARY_BASE64 = 4 * Math.ceil(MAX_BINARY_BYTES / 3);
type Written = Awaited<ReturnType<typeof binarySnapshot>>;
export interface BinaryStateWriteAccess extends BinaryStateReadAccess {
	checkWrite(): Promise<void>;
	assertReserved(canonicalDirectory: string): void;
	conflictError(): Error;
	cleanupFailed(error: unknown): void;
}
export interface BinaryStateWriteOptions {
	readonly signal: AbortSignal;
	serialize<T>(operation: () => Promise<T>): Promise<T>;
	/** Resolved inside the adapter's current mutation/caller scope, never retained across callers. */
	prepare(): BinaryStateWriteAccess;
}
export function writeBinaryStateFile(
	input: Omit<PluginBinaryStateWriteInput, "root">,
	options: BinaryStateWriteOptions,
): Promise<Written> {
	// Input is plugin JSON: bound before decoding and reject Buffer's permissive noncanonical forms.
	if (input.base64.length > MAX_BINARY_BASE64) throw new Error("Binary state exceeds the 4 MiB limit");
	const bytes = Buffer.from(input.base64, "base64");
	if (bytes.length > MAX_BINARY_BYTES || bytes.toString("base64") !== input.base64)
		throw new Error("Binary state requires canonical base64 within 4 MiB");
	return options.serialize(async () => {
		const access = options.prepare();
		const parentRelative = dirname(input.path) === "." ? "" : dirname(input.path);
		const parent = await access.resolvePath(parentRelative),
			identity = await lstat(parent);
		if (!identity.isDirectory()) throw new Error("Binary state parent must be an existing directory");
		const target = join(parent, basename(input.path));
		const check = async () => {
			await access.checkWrite();
			const actualParent = await access.resolvePath(parentRelative),
				currentParent = await lstat(actualParent);
			if (actualParent !== parent || currentParent.dev !== identity.dev || currentParent.ino !== identity.ino)
				throw new Error("Binary state parent changed after authorization");
			access.assertReserved(parent);
			if ((await readBinaryStateFile(input.path, access)).version !== input.expectedVersion)
				throw access.conflictError();
			for (const path of input.assertAbsent) {
				const absentParent = dirname(path) === "." ? "" : dirname(path);
				const directory = await access.resolvePath(absentParent);
				try {
					await lstat(join(directory, basename(path)));
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
					throw error;
				}
				throw new Error(`Binary write requires an absent sidecar: ${path}`);
			}
			options.signal.throwIfAborted();
		};
		await check();
		const temporary = join(parent, `.${basename(target)}.${randomUUID()}.tmp`);
		let committed = false;
		let temporaryIdentity: Stats | undefined;
		let outcome: { ok: true; result: Written } | { ok: false; error: unknown };
		try {
			const file = await open(
				temporary,
				constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW,
				0o600,
			);
			const [written] = await Promise.allSettled([
				(async () => {
					temporaryIdentity = await file.stat();
					await file.writeFile(bytes);
				})(),
			]);
			const [closed] = await Promise.allSettled([file.close()]);
			if (closed.status === "rejected") {
				access.cleanupFailed(closed.reason);
				throw new AggregateError(
					written.status === "rejected" ? [written.reason, closed.reason] : [closed.reason],
					"Binary temporary file could not be closed",
				);
			}
			if (written.status === "rejected") {
				if (!temporaryIdentity) access.cleanupFailed(written.reason);
				throw written.reason;
			}
			await check();
			if (input.expectedVersion === null) await link(temporary, target);
			else await rename(temporary, target);
			committed = true;
			// Finalization only reads this accepted operation's own target, even after cancellation.
			const result = await binarySnapshot(input.path, access);
			if (result.version !== createHash("sha256").update(bytes).digest("hex"))
				throw new Error("Binary state changed after atomic replacement");
			options.signal.throwIfAborted();
			outcome = { ok: true, result };
		} catch (error) {
			outcome = { ok: false, error };
		}
		try {
			if (temporaryIdentity) {
				const currentParent = await lstat(parent);
				if (
					currentParent.dev !== identity.dev ||
					currentParent.ino !== identity.ino ||
					!currentParent.isDirectory()
				)
					throw new Error("Binary temporary parent changed; explicit cleanup recovery is required");
				let current: Stats | undefined;
				try {
					current = await lstat(temporary);
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				if (current) {
					if (
						!current.isFile() ||
						current.dev !== temporaryIdentity.dev ||
						current.ino !== temporaryIdentity.ino
					)
						throw new Error("Binary temporary ownership changed; explicit cleanup recovery is required");
					await rm(temporary);
				}
			}
		} catch (error) {
			access.cleanupFailed(error);
			outcome = {
				ok: false,
				error: new AggregateError(
					outcome.ok ? [error] : [outcome.error, error],
					"Binary temporary cleanup failed; writer lease retained",
				),
			};
		}
		if (outcome.ok) return outcome.result;
		if (committed) {
			const error = new Error(
				"Binary write may have committed; a fresh approved caller must reconcile the stored SHA-256",
				{ cause: outcome.error },
			);
			Object.assign(error, { code: "EBINARYWRITEOUTCOMEUNKNOWN" });
			throw error;
		}
		throw outcome.error;
	});
}

/**
 * CAS JSON state on top of the binary writer: two-space JSON plus newline, at most 1 MiB, parsed readback.
 * Callers keep their own root handle, approval, queue, lease and error wording in `options`.
 */
export async function writeJsonStateFile(
	input: { readonly path: string; readonly value: unknown; readonly expectedVersion: string | null },
	options: BinaryStateWriteOptions & { readonly tooLarge: string },
) {
	const text = `${JSON.stringify(input.value, null, 2)}\n`;
	if (Buffer.byteLength(text) > 1024 * 1024) throw new Error(options.tooLarge);
	const base64 = Buffer.from(text).toString("base64");
	const raw = await writeBinaryStateFile({ ...input, base64, assertAbsent: [] }, options);
	const value: unknown = JSON.parse(Buffer.from(raw.base64, "base64").toString("utf8"));
	return { kind: "value" as const, value, version: raw.version };
}
