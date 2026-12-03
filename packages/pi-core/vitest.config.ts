import { defineConfig } from "vitest/config";
export default defineConfig({
	test: {
		pool: "forks",
		maxWorkers: 4,
		include: ["test/**/*.test.mjs"],
		setupFiles: ["test/setup.mjs"],
	},
});
