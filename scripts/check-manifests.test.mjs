import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { CAPABILITIES, validatePackageManifest } from "./check-manifests.mjs";
import { credentialFailures } from "./manifest-credentials.mjs";

const packageRoot = fileURLToPath(new URL("../packages/pi-core/", import.meta.url));
const packageJson = {
	name: "@example/plugin",
	version: "1.2.3",
	type: "module",
	files: ["dist", "plugin.manifest.json", "README.md"],
	dependencies: { "@gyoungwe/plugin-api": "^1.0.0" },
	peerDependencies: { "@earendil-works/pi-coding-agent": ">=1.1.0 <2" },
};
const valid = {
	schemaVersion: 1,
	id: "drone-example",
	version: "1.2.3",
	drone: { pluginApi: 1, resultContract: "drone-result/v3" },
	entrypoints: { extension: "./dist/index.mjs" },
	capabilities: ["analysis"],
	tools: ["example_run"],
	hosts: ["native-pi"],
	permissions: { filesystem: ["workspace-read"], network: [], subprocess: [], externalWrites: false },
};

function errors(manifest = valid, pkg = packageJson, root = packageRoot) {
	return validatePackageManifest(pkg, manifest, root).join("\n");
}

test("manifest checker accepts a complete declaration", () => assert.equal(errors(), ""));

test("documented capability vocabulary matches the manifest checker", async () => {
	const spec = await readFile(new URL("../docs/PLUGIN-SPEC.md", import.meta.url), "utf8");
	const vocabulary = spec.match(/^### 4\.1 [^\n]+\n\n([^。\n]+)。/mu);
	assert.ok(vocabulary, "PLUGIN-SPEC.md must include the capability vocabulary in section 4.1");
	const documented = new Set([...vocabulary[1].matchAll(/`([^`]+)`/gu)].map((match) => match[1]));
	assert.deepEqual(documented, CAPABILITIES);
});

test("service-only requires coexist with host capabilities and never need another plugin dependency", () => {
	assert.equal(
		errors({
			...valid,
			entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
			requires: { hostCapabilities: ["vault-read"] },
			drone: {
				...valid.drone,
				provides: { "audit.runtime": { version: 1, operations: ["read", "write"] } },
				requires: { tasks: { service: "task.runtime", version: 2 } },
				consumes: { acceptance: { servicePrefix: "task.acceptance:", version: 1 } },
			},
		}),
		"",
	);
});
for (const [declaration, expected] of [
	[
		{ provides: { "audit.runtime": { version: 1, operations: ["read", "read"] } } },
		/operations must be unique/,
	],
	[{ provides: { "audit.runtime": { version: 0, operations: ["read"] } } }, /positive safe integer/],
	[
		{ requires: { tasks: { service: "task.runtime", version: 1, package: "some-plugin" } } },
		/only accepts service and version/,
	],
	[{ provides: ["audit.runtime"] }, /must be an object/],
	[{ consumes: { acceptance: { servicePrefix: "", version: 1 } } }, /servicePrefix must have/],
	[
		{ consumes: { acceptance: { servicePrefix: "task.acceptance:", version: 1, package: "x" } } },
		/only accepts servicePrefix and version/,
	],
])
	test(`rejects invalid service declarations ${JSON.stringify(declaration)}`, () =>
		assert.match(
			errors({
				...valid,
				entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
				drone: { ...valid.drone, ...declaration },
			}),
			expected,
		));
test("service declarations require an actual managed owner", () =>
	assert.match(
		errors({
			...valid,
			drone: { ...valid.drone, provides: { "audit.runtime": { version: 1, operations: ["read"] } } },
		}),
		/requires desktopRuntime ownership/,
	));

test("temporary legacy migrations declare exact supported versions and a future removal version", () =>
	assert.equal(
		errors({
			...valid,
			entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
			drone: {
				...valid.drone,
				recordAdoptions: {
					recovery: {
						legacyType: "legacy-recovery-v1",
						fromVersions: ["0.2.0", "0.2.1"],
						removeBeforeVersion: "2.0.0",
					},
				},
			},
		}),
		"",
	));
for (const [declaration, expected] of [
	[
		{ legacyType: "plugin-record:other:private", fromVersions: ["0.2.1"], removeBeforeVersion: "2.0.0" },
		/source-owned namespace/,
	],
	[{ legacyType: "legacy-v1", fromVersions: ["0.2.x"], removeBeforeVersion: "2.0.0" }, /exact supported/],
	[
		{ legacyType: "legacy-v1", fromVersions: ["0.2.1"], removeBeforeVersion: "1.2.3" },
		/must be removed before/,
	],
	[
		{
			legacyType: "legacy-v1",
			fromVersions: ["0.2.1"],
			removeBeforeVersion: "2.0.0",
			arbitraryTypes: ["another"],
		},
		/only accepts/,
	],
])
	test(`rejects unsafe or expired record adoption ${JSON.stringify(declaration)}`, () =>
		assert.match(
			errors({
				...valid,
				entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
				drone: { ...valid.drone, recordAdoptions: { recovery: declaration } },
			}),
			expected,
		));
test("legacy record migration requires a managed owner", () =>
	assert.match(
		errors({
			...valid,
			drone: {
				...valid.drone,
				recordAdoptions: {
					recovery: { legacyType: "legacy-v1", fromVersions: ["0.2.1"], removeBeforeVersion: "2.0.0" },
				},
			},
		}),
		/requires desktopRuntime ownership/,
	));

const cases = [
	["id", { id: "bad" }, "id must match"],
	["version", { version: "9.9.9" }, "version must match"],
	["capability vocabulary", { capabilities: ["telepathy"] }, "unknown capability"],
	["entrypoint existence", { entrypoints: { extension: "./dist/missing.mjs" } }, "does not exist"],
	["entrypoint files coverage", { entrypoints: { extension: "./outside.mjs" } }, "not covered by files"],
	["permissions shape", { permissions: { filesystem: ["root-access"] } }, "invalid value"],
	["tools required", { tools: undefined }, "must declare tools"],
	["tools names", { tools: ["Bad Tool"] }, "invalid tool name"],
	["dependency rule", {}, "must not depend on another Drone plugin"],
	["runtime peer rule", {}, "Pi runtime must be a peerDependency"],
];

for (const [name, changes, expected] of cases) {
	test(`rejects ${name}`, () => {
		const manifest = { ...valid, ...changes };
		const pkg = { ...packageJson };
		if (name === "dependency rule") pkg.dependencies = { ...pkg.dependencies, "@gyoungwe/pi-other": "1.0.0" };
		if (name === "runtime peer rule")
			pkg.dependencies = { ...pkg.dependencies, "@earendil-works/pi-ai": "1.1.0" };
		assert.match(errors(manifest, pkg), new RegExp(expected));
	});
}

test("allows a UI-only package to omit tools", () => {
	const uiRoot = fileURLToPath(new URL("../packages/pi-core/", import.meta.url));
	const manifest = {
		...valid,
		entrypoints: { ui: "./ui/plugin.json" },
		capabilities: ["ui"],
		tools: undefined,
	};
	const pkg = { ...packageJson, version: "1.2.3", files: ["ui", "plugin.manifest.json"] };
	assert.equal(errors(manifest, pkg, uiRoot), "");
});

test("rejects contradictory external write declarations", () => {
	const manifest = {
		...valid,
		permissions: {
			filesystem: [],
			network: [],
			subprocess: [],
			externalWrites: true,
			readWrite: { read: true, write: false, delete: false },
		},
	};
	assert.match(errors(manifest), /externalWrites=true conflicts/);
});

test("rejects a readWrite write permission when external writes are disabled", () => {
	const manifest = {
		...valid,
		permissions: {
			filesystem: [],
			network: [],
			subprocess: [],
			externalWrites: false,
			readWrite: { read: true, write: true, delete: false },
		},
	};
	assert.match(errors(manifest), /externalWrites=false conflicts/);
});

// This is a bounded declared scope, not a general home-directory grant.
test("accepts application-state and rejects invented broad state roots", () => {
	assert.equal(
		errors({ ...valid, permissions: { ...valid.permissions, filesystem: ["application-state"] } }),
		"",
	);
	assert.equal(
		errors({ ...valid, permissions: { ...valid.permissions, filesystem: ["application-state-write"] } }),
		"",
	);
	assert.equal(
		errors({ ...valid, permissions: { ...valid.permissions, filesystem: ["configured-vault-write"] } }),
		"",
	);
	assert.match(
		errors({ ...valid, permissions: { ...valid.permissions, filesystem: ["application-state/**"] } }),
		/invalid value/,
	);
	assert.match(
		errors({ ...valid, permissions: { ...valid.permissions, filesystem: ["application-state-write/**"] } }),
		/invalid value/,
	);
});

test("resources must have a Desktop owner and real packaged entries", () => {
	const entrypoints = { desktopRuntime: "./dist/index.mjs", resources: { index: "./dist/index.mjs" } };
	assert.equal(errors({ ...valid, entrypoints }), "");
	assert.match(
		errors({ ...valid, entrypoints: { resources: entrypoints.resources } }),
		/resources require desktopRuntime/,
	);
	assert.match(
		errors({ ...valid, entrypoints: { ...entrypoints, resources: { index: "./dist/missing.mjs" } } }),
		/does not exist/,
	);
	assert.match(errors({ ...valid, entrypoints: { ...entrypoints, resources: [] } }), /nonempty resource IDs/);
	assert.match(
		errors({ ...valid, entrypoints: { ...entrypoints, resources: { "": "./dist/index.mjs" } } }),
		/nonempty resource IDs/,
	);
});

for (const token of ["binary-state-read", "binary-state-write"]) {
	test(`accepts independent ${token} without JSON or file permissions`, () => {
		assert.equal(errors({ ...valid, permissions: { ...valid.permissions, filesystem: [token] } }), "");
	});
}
test("read-only child session support is an explicit desktopRuntime declaration", () =>
	assert.equal(
		errors({
			...valid,
			entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
			drone: { ...valid.drone, nativeChildSessions: "read-only" },
		}),
		"",
	));
test("POST read endpoints must sit on a declared network host and need a managed owner", () => {
	const owned = {
		...valid,
		entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
		permissions: { ...valid.permissions, network: ["127.0.0.1:23119"] },
	};
	assert.equal(
		errors({ ...owned, drone: { ...valid.drone, networkReads: ["127.0.0.1:23119/connector/ping"] } }),
		"",
	);
	assert.match(
		errors({ ...owned, drone: { ...valid.drone, networkReads: ["api.example.org/search"] } }),
		/must be host\/path on a host in permissions.network/,
	);
	assert.match(errors({ ...owned, drone: { ...valid.drone, networkReads: [] } }), /non-empty array/);
	assert.match(
		errors({
			...valid,
			permissions: owned.permissions,
			drone: { ...valid.drone, networkReads: ["127.0.0.1:23119/connector/ping"] },
		}),
		/requires desktopRuntime ownership/,
	);
});
test("rejects child session support that is writable or has no managed owner", () => {
	assert.match(
		errors({
			...valid,
			entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
			drone: { ...valid.drone, nativeChildSessions: "write" },
		}),
		/must be "read-only"/,
	);
	assert.match(
		errors({ ...valid, drone: { ...valid.drone, nativeChildSessions: "read-only" } }),
		/requires desktopRuntime ownership/,
	);
});
test("task grants and session workspace reads are exact managed-owner declarations", () => {
	const owned = { ...valid, entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" } };
	const drone = { ...valid.drone, taskGrants: "request", workspaceRead: "session" };
	assert.equal(errors({ ...owned, drone }), "");
	assert.match(
		errors({ ...owned, drone: { ...drone, taskGrants: "always" } }),
		/drone.taskGrants must be "request"/,
	);
	assert.match(
		errors({ ...owned, drone: { ...drone, workspaceRead: "any" } }),
		/drone.workspaceRead must be "session"/,
	);
	const unowned = errors({ ...valid, drone });
	assert.match(unowned, /drone.taskGrants requires desktopRuntime ownership/);
	assert.match(unowned, /drone.workspaceRead requires desktopRuntime ownership/);
});
test("credential slots name declared hosts, a non-reserved header and need a managed owner", () => {
	const slot = {
		slot: "zotero-web",
		label: { zh: "密钥", en: "Key" },
		hosts: ["api.zotero.org"],
		header: "Zotero-API-Key",
		fields: ["libraryId"],
	};
	const owned = {
		...valid,
		entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
		permissions: { ...valid.permissions, network: ["api.zotero.org"] },
	};
	const withSlots = (manifest, credentials) => ({ ...manifest, drone: { ...valid.drone, credentials } });
	assert.equal(errors(withSlots(owned, [slot])), "");
	assert.equal(errors(withSlots(owned, [{ ...slot, header: "Authorization" }])), "");
	for (const bad of [
		[{ ...slot, hosts: ["evil.example.org"] }],
		[{ ...slot, header: "Cookie" }],
		[{ ...slot, label: { zh: "密钥" } }],
		[slot, slot],
		[],
	])
		assert.match(errors(withSlots(owned, bad)), /drone.credentials must list unique slots/);
	assert.match(
		errors(withSlots({ ...valid, permissions: owned.permissions }, [slot])),
		/requires desktopRuntime/,
	);
});

test("credential authentication requires host-managed Basic/Digest, Authorization and empty fields", () => {
	const slot = {
		slot: "webdav",
		label: { zh: "密码", en: "Password" },
		hosts: ["dav.example.org"],
		header: "Authorization",
		fields: [],
		authentication: "http-basic-digest",
	};
	const owned = {
		...valid,
		entrypoints: { ...valid.entrypoints, desktopRuntime: "./dist/index.mjs" },
		permissions: { ...valid.permissions, network: ["dav.example.org"] },
	};
	const withSlots = (credentials) => ({ ...owned, drone: { ...valid.drone, credentials } });
	const failures = (manifest) => credentialFailures(manifest).join("\n");
	assert.equal(failures(withSlots([slot])), "");
	const literalSlot = { ...slot };
	delete literalSlot.authentication;
	assert.equal(failures(withSlots([{ ...literalSlot, fields: ["libraryId"] }])), "");
	for (const authentication of ["http-digest", "", null, true, 1, [], {}])
		assert.match(failures(withSlots([{ ...slot, authentication }])), /drone.credentials authentication must/);
	for (const changes of [{ header: "X-Auth" }, { header: "authorization" }, { fields: ["username"] }])
		assert.match(failures(withSlots([{ ...slot, ...changes }])), /drone.credentials authentication must/);
	for (const credentials of [
		[{ ...slot, hosts: ["other.example.org"] }],
		[{ ...slot, label: { zh: "密码" } }],
		[slot, slot],
	])
		assert.match(failures(withSlots(credentials)), /drone.credentials must list unique slots/);
	assert.match(
		failures({ ...withSlots([slot]), entrypoints: valid.entrypoints }),
		/requires desktopRuntime ownership/,
	);
});
