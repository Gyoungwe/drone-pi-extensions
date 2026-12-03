// A throwaway package root with the entry files the manifest checker looks for. The manifest tests
// used packages/pi-core as their root until pi-core 1.0 dropped its manifest, dist/host and ui/.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function manifestPackageRoot() {
	const root = mkdtempSync(join(tmpdir(), "manifest-package-"));
	for (const file of ["dist/index.mjs", "src/index.ts", "ui/plugin.json"]) {
		mkdirSync(join(root, file, ".."), { recursive: true });
		writeFileSync(join(root, file), "");
	}
	return root;
}
