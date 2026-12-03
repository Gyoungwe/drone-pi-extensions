import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// No test may read or copy the developer's real ~/.pi/agent memory.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-core-agent-dir-"));
