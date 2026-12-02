import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
	boundedUtf8,
	buildContainerSandboxArgv,
	type ContainerProcess,
	type ContainerSandboxOptions,
	commandProcess,
	DEFAULT_CPUS,
	DEFAULT_MAX_PIDS,
	DEFAULT_MEMORY_BYTES,
	DEFAULT_TMPFS_BYTES,
	detectContainerRuntime,
	outputKind,
	prepareSandboxRunDirectory,
} from "./container-process.js";
import type {
	ControlledSandboxRunner,
	SandboxCapabilities,
	SandboxRunOutput,
	SandboxRunRequest,
	SandboxRunResult,
} from "./execution-types.js";
import { PluginResourceReservations } from "./reservations.js";

export type { ContainerProcess, ContainerSandboxOptions } from "./container-process.js";
export {
	buildContainerSandboxArgv,
	describeContainerExecution,
	detectContainerRuntime,
	prepareSandboxRunDirectory,
} from "./container-process.js";

/**
 * Real container-only runner. It mounts the selected project runs directory as
 * the sole writable volume, disables networking, drops capabilities, and uses
 * argv-only execution. It never falls back to a host interpreter.
 */
export class ContainerSandboxRunner implements ControlledSandboxRunner {
	readonly capabilities: SandboxCapabilities;
	private readonly runtime: "docker" | "podman";
	private readonly projectRoot: string;
	private readonly processRunner: ContainerProcess;
	private readonly options: Required<
		Pick<ContainerSandboxOptions, "maxPids" | "memoryBytes" | "cpus" | "tmpfsBytes">
	> &
		ContainerSandboxOptions;

	private constructor(runtime: "docker" | "podman", options: ContainerSandboxOptions) {
		this.runtime = runtime;
		this.projectRoot = resolve(options.projectRoot);
		this.processRunner = options.process ?? commandProcess();
		this.options = {
			...options,
			maxPids: options.maxPids ?? DEFAULT_MAX_PIDS,
			memoryBytes: options.memoryBytes ?? DEFAULT_MEMORY_BYTES,
			cpus: options.cpus ?? DEFAULT_CPUS,
			tmpfsBytes: options.tmpfsBytes ?? DEFAULT_TMPFS_BYTES,
		};
		this.capabilities = {
			kind: "container",
			languages: ["python", "r"],
			networkDisabled: true,
			writesOnlyToRunDirectory: true,
		};
	}

	/** Returns undefined if Docker/Podman is absent or its daemon cannot be reached. */
	static async create(options: ContainerSandboxOptions): Promise<ContainerSandboxRunner | undefined> {
		if (!isAbsolute(options.projectRoot)) throw new Error("projectRoot must be absolute");
		const processRunner = options.process ?? commandProcess();
		const runtime = await detectContainerRuntime(options.runtime, processRunner);
		return runtime
			? new ContainerSandboxRunner(runtime, { ...options, projectRoot: await realpath(options.projectRoot) })
			: undefined;
	}

	get runtimeName(): "docker" | "podman" {
		return this.runtime;
	}

	async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
		request.signal?.throwIfAborted();
		if (request.code.includes("\u0000")) throw new Error("Container code cannot contain a NUL byte");
		const canonicalRun = await prepareSandboxRunDirectory(
			this.projectRoot,
			request.runDirectory,
			request.signal,
		);
		request.signal?.throwIfAborted();
		const reservations = new PluginResourceReservations(this.options.reservationDirectory);
		reservations.reserve("execution-directories", [canonicalRun]);
		const token = randomUUID();
		const name = `drone-discovery-${token}`;
		const args = [
			"run",
			"--name",
			name,
			"--label",
			`drone.discovery.execution=${token}`,
			...buildContainerSandboxArgv(request, canonicalRun, this.options).slice(1),
		];
		const started = Date.now();
		return new Promise((resolveResult, reject) => {
			const child = spawn(this.runtime, args, {
				cwd: this.projectRoot,
				shell: false,
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stdout = "";
			let stderr = "";
			let producedBytes = 0;
			let retainedBytes = 0;
			let stopped: Error | undefined;
			let processError: Error | undefined;
			const max = request.maxOutputBytes;
			const append = (value: Buffer | string, target: "stdout" | "stderr") => {
				const text = typeof value === "string" ? value : value.toString("utf8");
				producedBytes += Buffer.byteLength(text);
				const retained = boundedUtf8(text, max - retainedBytes);
				retainedBytes += Buffer.byteLength(retained);
				if (target === "stdout") stdout += retained;
				else stderr += retained;
			};
			child.stdout.on("data", (value: Buffer) => append(value, "stdout"));
			child.stderr.on("data", (value: Buffer) => append(value, "stderr"));
			const stop = (reason: Error) => {
				if (stopped) return;
				stopped = reason;
				child.kill("SIGKILL");
			};
			const onAbort = () =>
				stop(
					request.signal?.reason instanceof Error ? request.signal.reason : new Error("container-aborted"),
				);
			const timer = setTimeout(() => stop(new Error("container-timeout")), request.timeoutMs);
			request.signal?.addEventListener("abort", onAbort, { once: true });
			if (request.signal?.aborted) onAbort();
			child.once("error", (error) => {
				processError = error;
			});
			child.once("close", (exitCode) => {
				clearTimeout(timer);
				request.signal?.removeEventListener("abort", onAbort);
				const outputs: SandboxRunOutput[] = [];
				if (stdout)
					outputs.push({
						text: stdout,
						contentKind: outputKind(stdout),
						classification: request.dataClassification,
					});
				if (stderr)
					outputs.push({ text: stderr, contentKind: "raw", classification: request.dataClassification });
				void this.removeOwnedContainer(name, token)
					.then(() => {
						try {
							reservations.dispose();
						} catch (cause) {
							throw Object.assign(
								new Error("Execution directory writer lease could not be released", { cause }),
								{ code: "DISCOVERY_CLEANUP_FAILED" },
							);
						}
					})
					.then(() => {
						if (stopped || processError) reject(stopped ?? processError);
						else
							resolveResult({
								exitCode: exitCode ?? 1,
								outputs,
								durationMs: Date.now() - started,
								producedBytes,
							});
					}, reject);
			});
		});
	}

	private async removeOwnedContainer(name: string, token: string): Promise<void> {
		try {
			const inspected = await this.processRunner(
				this.runtime,
				[
					"inspect",
					"--type",
					"container",
					"--format",
					'{{ index .Config.Labels "drone.discovery.execution" }}',
					name,
				],
				{},
			);
			if (inspected.exitCode === 0) {
				if (inspected.stdout.trim() !== token)
					throw new Error("Container ownership label does not match this execution");
				await this.processRunner(this.runtime, ["rm", "--force", name], {});
			}
			// A successful daemon query, rather than any nonzero inspect status, proves absence.
			const remaining = await this.processRunner(
				this.runtime,
				["container", "ls", "--all", "--filter", `name=^/${name}$`, "--format", "{{.Names}}"],
				{},
			);
			if (remaining.exitCode !== 0) throw new Error("Container daemon could not verify execution cleanup");
			if (remaining.stdout.split(/\r?\n/u).includes(name))
				throw new Error("Owned execution container is still present after cleanup");
		} catch (cause) {
			throw Object.assign(new Error("Discovery container cleanup could not be verified", { cause }), {
				code: "DISCOVERY_CLEANUP_FAILED",
			});
		}
	}
}

/** A capability object used by the service while Docker/Podman is unavailable. */
export function unavailableContainerCapabilities(): SandboxCapabilities {
	return {
		kind: "unavailable",
		languages: ["python", "r"],
		networkDisabled: false,
		writesOnlyToRunDirectory: false,
	};
}

export type {
	ExecutionReceiptAtomicWrite,
	ExecutionReceiptWriteBoundary,
	SignedExecutionReceipt,
} from "./execution-storage.js";
export { NodeExecutionReceiptStorage } from "./execution-storage.js";
export type {
	ExecutionIdentity,
	ExecutionPrivateReceipt,
	ExecutionReceiptStorage,
} from "./execution-transactions.js";
export { ExecutionTransactions, executionOwnerKey } from "./execution-transactions.js";
export type * from "./execution-types.js";
