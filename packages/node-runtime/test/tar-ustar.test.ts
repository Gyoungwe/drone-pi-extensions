import { describe, expect, it } from "vitest";
import { readTarNumber, TAR_BLOCK_SIZE, verifyTarHeaderChecksum } from "../src/tar-ustar.js";

describe("tar-ustar numeric and checksum validation", () => {
	it("parses valid octal and positive base-256 numbers", () => {
		const octal = Buffer.from("0000644\0", "ascii");
		expect(readTarNumber(octal, 0, octal.length)).toBe(0o644);

		const empty = Buffer.alloc(12, 0);
		expect(readTarNumber(empty, 0, 12)).toBe(0);

		const base256 = Buffer.from([0x80, 0x00, 0x00, 0x01, 0x00]);
		expect(readTarNumber(base256, 0, base256.length)).toBe(256);
	});

	it("rejects negative base-256 numbers and unsafe integer overflows", () => {
		const neg = Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe]);
		expect(() => readTarNumber(neg, 0, neg.length)).toThrow(/Negative tar base-256/);

		const negBit = Buffer.from([0xc0, 0x00, 0x00, 0x01]);
		expect(() => readTarNumber(negBit, 0, negBit.length)).toThrow(/Negative tar base-256/);

		const overflow = Buffer.from([0x80, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
		expect(() => readTarNumber(overflow, 0, overflow.length)).toThrow(/safe integer/i);
	});

	it("rejects malformed octal fields with non-octal characters", () => {
		for (const bad of ["128\0", "12abc\0", "-077\0", "0x10\0", "12 34\0"]) {
			const buf = Buffer.from(bad, "ascii");
			expect(() => readTarNumber(buf, 0, buf.length)).toThrow(/Invalid tar octal/);
		}
	});

	it("validates tar header checksum strictly", () => {
		const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
		header.write("hello.txt", 0, "utf8");
		const sum = header.reduce((acc, byte, idx) => acc + (idx < 148 || idx >= 156 ? byte : 32), 0);
		header.write(sum.toString(8).padStart(6, "0"), 148, "ascii");
		expect(verifyTarHeaderChecksum(header)).toBe(true);

		header.write("12abc\0", 148, "ascii");
		expect(verifyTarHeaderChecksum(header)).toBe(false);
	});
});
