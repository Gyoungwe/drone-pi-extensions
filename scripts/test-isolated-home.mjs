// Test isolation for every package: point HOME, USERPROFILE and PI_CODING_AGENT_DIR at a fresh
// folder of this test process, even when the developer's shell already sets them, so no test
// reads or writes the real ~/.pi (pi-discovery receipts landed there before; Drone T762 33fe7ceb).
// Loaded as a vitest `setupFiles` entry and as `node --import` for `node --test` (the runner
// passes `--import` on to each test-file process). The home sits in the package's ignored
// node_modules/.cache, not under the temp root, so temp paths are never "home or its ancestor"
// (permission tests fail there). One folder per process, emptied per load; folders of processes
// that are gone are removed.
import { mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join, relative } from "node:path";

const PREFIX = "pi-test-home-";

function alive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// EPERM: the process exists but belongs to someone else.
		return error.code === "EPERM";
	}
}

const cache = join(process.cwd(), "node_modules", ".cache");
mkdirSync(cache, { recursive: true });
for (const name of readdirSync(cache)) {
	const pid = name.startsWith(PREFIX) ? Number(name.slice(PREFIX.length)) : 0;
	if (pid && pid !== process.pid && !alive(pid)) rmSync(join(cache, name), { recursive: true, force: true });
}
const home = join(cache, `${PREFIX}${process.pid}`);
rmSync(home, { recursive: true, force: true });
mkdirSync(home);
process.env.HOME = home;
process.env.USERPROFILE = home;
const agentDir = join(home, ".pi", "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;

const realPi = join(userInfo().homedir, ".pi");
if (homedir() === userInfo().homedir || !relative(realPi, agentDir).startsWith(".."))
	throw new Error(`test home is not isolated: ${homedir()}`);
