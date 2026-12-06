import { endpointHostScope as runtimeEndpointHostScope } from "@gyoungwe/node-runtime/url-guard";

export type EndpointHostScope = "loopback" | "lan" | "remote";

export function endpointHostScope(endpoint: string): EndpointHostScope {
	return runtimeEndpointHostScope(endpoint);
}
