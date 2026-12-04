import { defineConfig } from "vitest/config";

export default defineConfig({
	root: import.meta.dirname,
	test: {
		pool: "forks",
		maxWorkers: 4,
		include: ["test/**/*.test.ts"],
		environment: "node",
		setupFiles: ["../../scripts/test-isolated-home.mjs"],
	},
});
