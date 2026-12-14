import { readFileSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { writeFileAtomic, writeFileAtomicSync } from "./fs-atomic.js";

/** Tri-state read result: ok/missing carry a value; corrupted carries only the parse error. */
export type ReadResult<T> = { kind: "ok" | "missing"; value: T } | { kind: "corrupted"; error: unknown };

/** Thrown on update paths when the existing file is corrupted so defaults never overwrite real data. */
export class JsonStoreCorruptedError extends Error {
	readonly code = "ESTATECORRUPTED";
	constructor(
		readonly path: string,
		readonly cause?: unknown,
	) {
		super(`配置文件损坏：${path}，请修复或删除后重试`);
		this.name = "JsonStoreCorruptedError";
	}
}

export interface JsonStoreOptions<T> {
	/** Absolute path to the target JSON file. */
	path: string;
	/** Stable storage ID registered by the owner; must not be empty. */
	storageId: string;
	/** Fallback value factory for missing/corrupted reads (called fresh each time). */
	defaultValue: () => T;
	/** Optional file mode (e.g. 0o600); defaults to process umask. */
	mode?: number;
	/** Custom parser (defaults to JSON.parse). */
	parse?: (raw: string) => T;
	/** Custom serializer (defaults to pretty JSON.stringify). */
	serialize?: (value: T) => string;
	/** Optional warning sink for fallback reads; never logs raw payloads. */
	onWarn?: (message: string, path: string, error: unknown) => void;
}

const queues = new Map<string, Promise<void>>();

function enqueue<T>(path: string, op: () => Promise<T>): Promise<T> {
	const key = resolve(path);
	const prev = queues.get(key) ?? Promise.resolve();
	const next = prev.then(op, op);
	const settled = next.then(
		() => undefined,
		() => undefined,
	);
	queues.set(key, settled);
	void settled.then(() => {
		if (queues.get(key) === settled) queues.delete(key);
	});
	return next;
}

function isEnoent(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { code?: string }).code === "ENOENT";
}

const defaultWarn = (message: string): void => {
	console.warn("json-store", message);
};

export class JsonStore<T> {
	private readonly path: string;
	readonly storageId: string;
	private readonly defaultValue: () => T;
	private readonly mode: number | undefined;
	private readonly parse: (raw: string) => T;
	private readonly serialize: (value: T) => string;
	private readonly onWarn: (message: string, path: string, error: unknown) => void;

	constructor(options: JsonStoreOptions<T>) {
		if (!options.storageId.trim()) throw new Error("JsonStore storageId cannot be empty");
		this.path = options.path;
		this.storageId = options.storageId;
		this.defaultValue = options.defaultValue;
		this.mode = options.mode;
		this.parse = options.parse ?? (JSON.parse as (raw: string) => T);
		this.serialize = options.serialize ?? ((value) => JSON.stringify(value, null, 2));
		this.onWarn = options.onWarn ?? defaultWarn;
	}

	private classify(text: string): ReadResult<T> {
		try {
			return { kind: "ok", value: this.parse(text) };
		} catch (error) {
			return { kind: "corrupted", error };
		}
	}

	private async readRaw(): Promise<ReadResult<T>> {
		let text: string;
		try {
			text = await readFile(this.path, "utf8");
		} catch (err) {
			if (isEnoent(err)) return { kind: "missing", value: this.defaultValue() };
			throw err;
		}
		return this.classify(text);
	}

	private readRawSync(): ReadResult<T> {
		let text: string;
		try {
			text = readFileSync(this.path, "utf8");
		} catch (err) {
			if (isEnoent(err)) return { kind: "missing", value: this.defaultValue() };
			throw err;
		}
		return this.classify(text);
	}

	private async writeInternal(value: T, beforeCommit?: () => Promise<void>): Promise<void> {
		await writeFileAtomic(this.path, `${this.serialize(value)}\n`, {
			mode: this.mode,
			mkdir: true,
			exactMode: true,
			windowsRetry: true,
			beforeCommit,
		});
	}

	private writeInternalSync(value: T): void {
		writeFileAtomicSync(this.path, `${this.serialize(value)}\n`, {
			mode: this.mode,
			mkdir: true,
			exactMode: true,
			windowsRetry: true,
		});
	}

	async read(): Promise<T> {
		try {
			const result = await this.readRaw();
			if (result.kind === "corrupted") {
				this.onWarn("json 文件损坏，read 回退默认值", this.path, result.error);
				return this.defaultValue();
			}
			return result.value;
		} catch (err) {
			this.onWarn("json 文件读取失败，read 回退默认值", this.path, err);
			return this.defaultValue();
		}
	}

	readSync(): T {
		try {
			const result = this.readRawSync();
			if (result.kind === "corrupted") {
				this.onWarn("json 文件损坏，readSync 回退默认值", this.path, result.error);
				return this.defaultValue();
			}
			return result.value;
		} catch (err) {
			this.onWarn("json 文件读取失败，readSync 回退默认值", this.path, err);
			return this.defaultValue();
		}
	}

	async readStrict(): Promise<T> {
		return enqueue(this.path, async () => {
			const result = await this.readRaw();
			if (result.kind === "corrupted") throw new JsonStoreCorruptedError(this.path, result.error);
			return result.value;
		});
	}

	readStrictSync(): T {
		const result = this.readRawSync();
		if (result.kind === "corrupted") throw new JsonStoreCorruptedError(this.path, result.error);
		return result.value;
	}

	// biome-ignore lint/suspicious/noConfusingVoidType: block mutators return void while replacement mutators return T.
	async update(mutator: (draft: T) => T | void): Promise<T> {
		return enqueue(this.path, async () => {
			const result = await this.readRaw();
			if (result.kind === "corrupted") throw new JsonStoreCorruptedError(this.path, result.error);
			let value = result.value;
			const replacement = mutator(value);
			if (replacement !== undefined) value = replacement;
			await this.writeInternal(value);
			return value;
		});
	}

	// biome-ignore lint/suspicious/noConfusingVoidType: block mutators return void while replacement mutators return T.
	updateSync(mutator: (draft: T) => T | void): T {
		const result = this.readRawSync();
		if (result.kind === "corrupted") throw new JsonStoreCorruptedError(this.path, result.error);
		let value = result.value;
		const replacement = mutator(value);
		if (replacement !== undefined) value = replacement;
		this.writeInternalSync(value);
		return value;
	}

	async writeChecked<R>(value: T, boundary: { check(): Promise<void>; readBack(): Promise<R> }): Promise<R> {
		return enqueue(this.path, async () => {
			await boundary.check();
			await this.writeInternal(value, boundary.check);
			return boundary.readBack();
		});
	}

	async updateChecked<R>(
		mutator: (draft: T) => T,
		boundary: { check(): Promise<void>; readBack(written: T): Promise<R> },
	): Promise<R> {
		return enqueue(this.path, async () => {
			await boundary.check();
			const result = await this.readRaw();
			if (result.kind === "corrupted") throw new JsonStoreCorruptedError(this.path, result.error);
			const value = mutator(result.value);
			await this.writeInternal(value, boundary.check);
			return boundary.readBack(value);
		});
	}

	async removeChecked<R>(boundary: { check(): Promise<void>; readBack(): Promise<R> }): Promise<R> {
		return enqueue(this.path, async () => {
			await boundary.check();
			await rm(this.path);
			return boundary.readBack();
		});
	}

	async write(value: T): Promise<void> {
		return enqueue(this.path, () => this.writeInternal(value));
	}

	writeSync(value: T): void {
		this.writeInternalSync(value);
	}
}
