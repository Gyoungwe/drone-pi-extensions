import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in HTTP service on 127.0.0.1 for the web tools' tests: no test of `web_search`,
 * `literature_search` or `fetch_content` reaches the network or a private address.
 */
export async function loopback(listener: RequestListener) {
	const server = createServer(listener);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () =>
			new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	};
}
