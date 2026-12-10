import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

function isOutside(root: string, target: string): boolean {
	const rel = relative(root, target);
	return isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
}

export function validateResumePath(path: string, sessionDir: string): string {
	const root = resolve(sessionDir);
	const absolute = resolve(path);
	if (isOutside(root, absolute)) {
		throw new Error("resumeSessionFile must be inside the isolated bot child session directory.");
	}
	try {
		const realRoot = realpathSync(root);
		const realFile = realpathSync(absolute);
		if (isOutside(realRoot, realFile) || !statSync(realFile).isFile()) {
			throw new Error("resumeSessionFile must be inside the isolated bot child session directory.");
		}
		return realFile;
	} catch (error) {
		if (error instanceof Error && error.message.includes("inside the isolated")) throw error;
		throw new Error(
			"resumeSessionFile must be an existing file inside the isolated bot child session directory.",
		);
	}
}
