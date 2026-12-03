import { defineConfig } from "vitest/config";

// Temporary HOME and PI_CODING_AGENT_DIR per test process: never the real ~/.pi.
export default defineConfig({ test: { setupFiles: ["../../scripts/test-isolated-home.mjs"] } });
