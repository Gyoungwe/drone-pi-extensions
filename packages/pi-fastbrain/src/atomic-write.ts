import { writeFileAtomic, writeFileAtomicSync } from "@gyoungwe/node-runtime/fs-atomic";

export interface AtomicWriteSyncOptions {
	mode?: number;
	mkdir?: boolean;
	dirMode?: number;
}

export interface AtomicWriteOptions extends AtomicWriteSyncOptions {
	beforeCommit?: () => Promise<void>;
}

export function atomicWriteFile(
	targetPath: string,
	data: string | Uint8Array,
	options: AtomicWriteOptions = {},
) {
	return writeFileAtomic(targetPath, data, {
		...options,
		mkdir: options.mkdir !== false,
		exactMode: true,
		windowsRetry: true,
	});
}

export function atomicWriteFileSync(
	targetPath: string,
	data: string | Uint8Array,
	options: AtomicWriteSyncOptions = {},
) {
	return writeFileAtomicSync(targetPath, data, {
		...options,
		mkdir: options.mkdir !== false,
		exactMode: true,
		windowsRetry: true,
	});
}
