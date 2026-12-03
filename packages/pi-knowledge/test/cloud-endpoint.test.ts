import { expect, it } from "vitest";
import { endpointOrigin } from "../src/cloud/cloud.js";

it("allows HTTP only for localhost, loopback IPs, and RFC1918 IPv4 literals", () => {
	for (const endpoint of [
		"http://localhost",
		"http://127.0.0.0",
		"http://127.255.255.255",
		"http://[::1]",
		"http://10.0.0.0",
		"http://10.255.255.255",
		"http://172.16.0.0",
		"http://172.31.255.255",
		"http://192.168.0.0",
		"http://192.168.255.255",
	])
		expect(endpointOrigin(endpoint)).toBe(new URL(endpoint).origin);
});

it("requires HTTPS outside the allowed literal addresses and rejects disguised IPs", () => {
	for (const endpoint of [
		"http://nas.local",
		"http://mynas",
		"http://localhost.example.com",
		"http://192.168.1.1.example.com",
		"http://3232235777",
		"http://0300.0250.1.1",
		"http://0xc0a80101",
		"http://0xc0.0xa8.0x1.0x1",
		"http://[::ffff:192.168.1.1]",
		"http://9.255.255.255",
		"http://11.0.0.0",
		"http://192.167.255.255",
		"http://192.169.0.0",
		"http://172.15.255.255",
		"http://172.32.0.0",
	])
		expect(() => endpointOrigin(endpoint)).toThrow("invalid_endpoint");

	for (const endpoint of ["https://nas.local", "https://mynas"])
		expect(endpointOrigin(endpoint)).toBe(new URL(endpoint).origin);
});
