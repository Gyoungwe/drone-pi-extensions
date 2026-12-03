import assert from "node:assert/strict";
import test from "node:test";
import { pureExtensionFailures } from "./pure-extension.mjs";

test("pure Pi extensions need no manifest but must drop the Plugin API and ship a read-only entry", () => {
	assert.deepEqual(
		pureExtensionFailures({ name: "@example/pure", pi: { extensions: ["./dist/index.readonly.mjs"] } }),
		[],
	);
	assert.deepEqual(
		pureExtensionFailures({
			name: "@example/legacy",
			files: ["dist", "plugin.manifest.json"],
			dependencies: { "@gyoungwe/plugin-api": "^3.0.0" },
			pi: { extensions: ["./dist/index.mjs"] },
		}),
		[
			"@example/legacy: pure Pi extension must not reference @gyoungwe/plugin-api",
			"@example/legacy: pure Pi extension must not publish plugin.manifest.json",
			"@example/legacy: pure Pi extension must list a dist/*.readonly.mjs entry in pi.extensions",
		],
	);
});
