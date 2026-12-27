import { defineConfig } from "vitest/config";
export default defineConfig({
	test: {
		pool: "forks",
		maxWorkers: 4,
		include: ["test/**/*.test.{mjs,ts}"],
		setupFiles: ["../../scripts/test-isolated-home.mjs"],
	},
});
