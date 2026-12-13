import { READ_ONLY, type ToolMeta, versionedResult } from "../tool-meta.js";
import { CONNECTOR_CONTRACT_VERSION, type ConnectorDescriptor } from "./contracts.js";
import { type ConnectorRegistry, createConnectorRegistry, validateConnectorDescriptor } from "./registry.js";

export * from "./contracts.js";
export * from "./registry.js";

interface ConnectorTool extends ToolMeta {
	readonly name: "connector_list" | "connector_get";
	readonly label: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
	execute(toolCallId: string, params: { readonly id?: unknown }): Promise<ReturnType<typeof result>>;
}

export interface PiToolRegistrar {
	registerTool(tool: ConnectorTool): void;
}

export interface PiConnectorsRegistrationOptions {
	readonly registry?: ConnectorRegistry;
}

const result = versionedResult;

function boundedId(value: unknown): string {
	const normalized = String(value ?? "")
		.normalize("NFKC")
		.trim();
	if (!/^[a-z0-9][a-z0-9-]{1,63}$/u.test(normalized))
		throw new Error("connector id must be a non-empty bounded identifier");
	return normalized;
}

function descriptorView(descriptor: ConnectorDescriptor) {
	return {
		id: descriptor.id,
		version: descriptor.version,
		kind: descriptor.kind,
		label: descriptor.label,
		description: descriptor.description,
		enabledByDefault: descriptor.enabledByDefault,
		permissions: descriptor.permissions,
	};
}

export function registerPiConnectors(
	pi: PiToolRegistrar,
	options: PiConnectorsRegistrationOptions = {},
): { readonly tools: readonly ["connector_list", "connector_get"]; readonly registry: ConnectorRegistry } {
	const registry = options.registry ?? createConnectorRegistry();
	pi.registerTool({
		name: "connector_list",
		label: "Connectors · list",
		description:
			"List host-neutral connector declarations, including capabilities, hosts, network scope, credentials and side effects. This performs no network or filesystem I/O.（列出外部数据源连接器）",
		...READ_ONLY,
		parameters: { type: "object", properties: {} },
		async execute() {
			return result({
				contractVersion: CONNECTOR_CONTRACT_VERSION,
				connectors: registry.list().map(descriptorView),
			});
		},
	});

	pi.registerTool({
		name: "connector_get",
		label: "Connectors · inspect",
		description:
			"Inspect one connector declaration. Execution, credentials, browser navigation and writes remain host responsibilities.（查看单个数据源连接器详情）",
		...READ_ONLY,
		parameters: {
			type: "object",
			properties: { id: { type: "string", minLength: 2, maxLength: 64 } },
			required: ["id"],
		},
		async execute(_id, params) {
			const descriptor = registry.require(boundedId(params?.id));
			return result({ contractVersion: CONNECTOR_CONTRACT_VERSION, connector: descriptorView(descriptor) });
		},
	});

	return { tools: ["connector_list", "connector_get"], registry };
}

export function assertConnectorDescriptor(descriptor: ConnectorDescriptor): ConnectorDescriptor {
	validateConnectorDescriptor(descriptor);
	return descriptor;
}
