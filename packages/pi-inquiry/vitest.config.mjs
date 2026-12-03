export default {
	test: {
		pool: "forks",
		maxWorkers: 1,
		minWorkers: 1,
		include: ["test/**/*.test.{ts,mjs}"],
		setupFiles: ["../../scripts/test-isolated-home.mjs"],
	},
};
