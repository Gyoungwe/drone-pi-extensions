import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import {
	type ContainerSandboxOptions,
	ContainerSandboxRunner,
	type ControlledSandboxRunner,
	describeContainerExecution,
	type ExecutionIdentity,
	ExecutionTransactions,
	NodeExecutionReceiptStorage,
	prepareSandboxRunDirectory,
	type SandboxRunResult,
} from "@gyoungwe/node-runtime/execution";
import type { NativeCaller } from "./native-host.js";
import { hash } from "./native-state.js";
import type { ExecutionDescription, ExecutionInput } from "./runtime-ports.js";

/** Harness compute tool for sandboxed runs (README "Remote execution"); plain Pi has none and runs locally. */
export const SANDBOX_TOOL = "compute_sandbox_run";
type Container = Pick<ContainerSandboxOptions, "runtime" | "pythonImage" | "rImage">;

const agentDirectory = () => process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const hasTool = (context: ExtensionToolContext) => context.tools.some((tool) => tool.name === SANDBOX_TOOL);

/** Runs through `ctx.executeTool()`, so Pi's permission checks and hooks apply as to a model call. */
function remoteRunner(context: ExtensionToolContext, input: ExecutionInput): ControlledSandboxRunner {
	return {
		capabilities: {
			kind: "container",
			languages: [input.language],
			networkDisabled: true,
			writesOnlyToRunDirectory: true,
		},
		async run(request) {
			const outcome = await context.executeTool(SANDBOX_TOOL, { v: 1, ...input }, { signal: request.signal });
			const details = outcome.result.details as (SandboxRunResult & { v?: unknown }) | undefined;
			if (outcome.isError || details?.v !== 1 || !Array.isArray(details.outputs))
				throw new Error(`${SANDBOX_TOOL} did not return a v1 run result`);
			return {
				exitCode: details.exitCode,
				outputs: details.outputs,
				durationMs: details.durationMs,
				producedBytes: details.producedBytes,
			};
		},
	};
}

/** The approval dialog can outlast a cwd or session switch; re-check the live caller after it. */
async function assertLive(caller: NativeCaller) {
	caller.signal.throwIfAborted();
	const workspace = await realpath(caller.context.cwd);
	if (
		workspace !== caller.scope.workspaceDirectory ||
		caller.context.sessionManager.getSessionId() !== caller.scope.sessionId
	)
		throw new Error("Native execution caller or canonical workspace changed");
}

async function approveRun(caller: NativeCaller, request: ExecutionInput, remote: boolean) {
	if (!caller.context.hasUI)
		throw new Error("Native execution requires interactive approval; headless calls cannot authorize code");
	const where = remote
		? `Runs through the ${SANDBOX_TOOL} compute tool.`
		: "Network disabled; only this runs directory writable; no image pull.";
	const approved = await caller.context.ui.confirm(
		"Bounded container execution",
		`Workspace: ${caller.scope.workspaceDirectory}\nCreator SDK session: ${caller.scope.sessionId}\nLanguage: ${request.language}\nDirectory: ${request.runDirectory}\nImage ID: ${request.image}\nData: ${request.dataClassification}\nTimeout: ${request.timeoutMs}ms; output: ${request.maxOutputBytes} bytes\n${where}\nCode:\n${request.code}`,
		{ signal: caller.signal },
	);
	if (!approved) throw new Error("Native execution was not approved");
	await assertLive(caller);
}

async function describe(container: Container, caller: NativeCaller): Promise<ExecutionDescription> {
	const available = await describeContainerExecution(container);
	const remote = hasTool(caller.context) ? { remote: SANDBOX_TOOL } : {};
	return {
		kind: available.runtime || remote.remote ? "container" : "unavailable",
		images: available.images,
		networkDisabled: true,
		writesOnlyToRunDirectory: true,
		...remote,
	};
}

/** Local engine: only the configured, already cached exact image; never pulls. */
async function localRunner(
	container: Container,
	leaseDirectory: string | undefined,
	caller: NativeCaller,
	request: ExecutionInput,
) {
	const available = await describeContainerExecution(container);
	if (!available.runtime || !available.images[request.language])
		throw Object.assign(new Error("Configured language image is not cached; no image was pulled"), {
			code: "EXECUTION_IMAGE_NOT_CACHED",
		});
	if (available.images[request.language] !== request.image)
		throw Object.assign(new Error("Requested image does not match the configured cached language image"), {
			code: "EXECUTION_IMAGE_MISMATCH",
		});
	const workspace = caller.scope.workspaceDirectory;
	await prepareSandboxRunDirectory(workspace, request.runDirectory, caller.signal);
	const runner = await ContainerSandboxRunner.create({
		...container,
		runtime: available.runtime,
		projectRoot: workspace,
		pythonImage: request.image,
		rImage: request.image,
		reservationDirectory: leaseDirectory,
	});
	if (!runner) throw new Error("Native container runtime became unavailable after approval");
	return runner;
}

/** Receipts live in `<agent dir>/pi-discovery/execution-receipts`, signed with a per-process key. */
function createReceiptOwner() {
	const applicationId = randomUUID(),
		executionKey = randomBytes(32);
	let owner: Promise<ExecutionTransactions> | undefined;
	let sourceIdentity: Promise<string> | undefined;
	const transactions = () => {
		owner ??= (async () => {
			const root = join(agentDirectory(), "pi-discovery");
			await mkdir(root, { recursive: true, mode: 0o700 });
			const storage = await NodeExecutionReceiptStorage.create(
				join(await realpath(root), "execution-receipts"),
				executionKey,
			);
			return new ExecutionTransactions(storage);
		})().catch((error) => {
			owner = undefined;
			throw error;
		});
		return owner;
	};
	const identity = async (caller: NativeCaller): Promise<ExecutionIdentity> => {
		sourceIdentity ??= readFile(new URL(import.meta.url), "utf8").then(hash);
		return {
			pluginId: "@gyoungwe/pi-discovery",
			sourceIdentity: await sourceIdentity,
			applicationId,
			sessionId: caller.scope.sessionId,
			workspaceId: caller.scope.workspaceId,
		};
	};
	return { transactions, identity, drain: async () => (owner ? (await owner).drain() : undefined) };
}

export function createExecutionPorts(container: () => Container, leaseDirectory?: string) {
	const { transactions, identity, drain } = createReceiptOwner();
	const cancel = async (caller: NativeCaller, requestId: string) => {
		const executions = await transactions(),
			id = await identity(caller);
		const receipt = await executions.receipt(id, requestId);
		if (receipt.kind === "missing" || receipt.receipt.status !== "accepted") return receipt;
		const detail = `Workspace: ${caller.scope.workspaceDirectory}\nCreator SDK session: ${caller.scope.sessionId}\nCancel accepted request ${requestId} and wait for its owned resources and terminal receipt?`;
		if (
			!caller.context.hasUI ||
			!(await caller.context.ui.confirm("Cancel owned execution", detail, { signal: caller.signal }))
		)
			throw new Error("Native execution cancellation was not approved");
		await assertLive(caller);
		return executions.cancel(id, requestId);
	};
	const run = async (caller: NativeCaller, request: ExecutionInput) => {
		if (!/^sha256:[a-f0-9]{64}$/.test(request.image))
			throw new Error("Native execution requires an exact image ID");
		const remote = hasTool(caller.context);
		await approveRun(caller, request, remote);
		const runner = remote
			? remoteRunner(caller.context, request)
			: await localRunner(container(), leaseDirectory, caller, request);
		return (await transactions()).run(request, await identity(caller), runner, caller.signal);
	};
	return {
		async call(name: string, input: unknown, caller: NativeCaller): Promise<unknown> {
			if (name === "execution.describe") return describe(container(), caller);
			const requestId = (input as { requestId: string }).requestId;
			if (name === "execution.receipt")
				return (await transactions()).receipt(await identity(caller), requestId);
			if (name === "execution.cancel") return cancel(caller, requestId);
			if (name === "execution.run") return run(caller, input as ExecutionInput);
			throw new Error(`Unknown native execution capability: ${name}`);
		},
		drain,
	};
}
