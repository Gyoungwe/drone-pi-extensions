import type { SshProbeSnapshot } from "./contracts.js";

/**
 * Single POSIX read-only probe command that emits KEY=VALUE markers on both Linux and macOS.
 */
export const SSH_PROBE_REMOTE_COMMAND = [
	'printf "OS=%s\\nARCH=%s\\nHOST=%s\\n" "$(uname -s 2>/dev/null)" "$(uname -m 2>/dev/null)" "$(uname -n 2>/dev/null)"',
	'if [ -r /etc/os-release ]; then awk -F= \'/^PRETTY_NAME=/{gsub(/^"|"$/,"",$2); print "PRETTY="$2; exit}\' /etc/os-release 2>/dev/null; elif command -v sw_vers >/dev/null 2>&1; then printf "PRETTY=%s %s\\n" "$(sw_vers -productName 2>/dev/null)" "$(sw_vers -productVersion 2>/dev/null)"; fi',
	'CPUS=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo "")',
	'printf "CPUS=%s\\n" "$CPUS"',
	'if [ -r /proc/meminfo ]; then awk \'/^MemTotal:/{print "MEM_TOTAL_KB="$2} /^MemAvailable:/{print "MEM_AVAIL_KB="$2}\' /proc/meminfo 2>/dev/null; elif command -v sysctl >/dev/null 2>&1; then printf "MEM_TOTAL_B=%s\\n" "$(sysctl -n hw.memsize 2>/dev/null)"; fi',
	'df -Pk / 2>/dev/null | awk \'NR==2{print "DISK_KB="$2" "$4" "$5}\'',
].join("; ");

const SECRET_ASSIGN_RE =
	/\b[A-Za-z0-9_.-]*(?:token|password|passwd|secret|key|authorization)=(?:"[^"]*"|'[^']*'|\S+)/giu;
const SECRET_FLAG_RE = /(?:--?(?:password|passwd|token|secret|api-key))\s+(?:"[^"]*"|'[^']*'|\S+)/giu;
const BASIC_USER_FLAG_RE = /(?:^|\s)(?:--user|-u)\s+(?:"[^"]*:[^"]*"|'[^']*:[^']*'|\S+:\S+)/giu;
const SSHPASS_FLAG_RE = /\bsshpass\s+-p\s+(?:"[^"]*"|'[^']*'|\S+)/giu;
const URL_CRED_RE = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu;
const AUTH_HEADER_RE =
	/((?:authorization|x-api-key|api-key)\s*:\s*(?:(?:bearer|basic|token|apikey)\s+)?)\S+/giu;
const PEM_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/gu;
const KNOWN_TOKEN_RE = /\b(?:ghp_|github_pat_|sk-[A-Za-z0-9_-]{6,}|xox[baprs]-|AKIA[0-9A-Z]{12,})[^\s"'`]*/gu;

function parsePositiveInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const n = Number.parseInt(raw.trim(), 10);
	return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const n = Number.parseInt(raw.trim(), 10);
	return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parsePercent(raw: string | undefined): number | undefined {
	if (!raw) return undefined;
	const cleaned = raw.trim().replace(/%$/u, "");
	const n = Number.parseInt(cleaned, 10);
	return Number.isSafeInteger(n) && n >= 0 && n <= 100 ? n : undefined;
}

function formatPlatform(os?: string, arch?: string, pretty?: string): string {
	const base = [os, arch].filter(Boolean).join(" ").trim();
	if (base && pretty) return `${base} (${pretty})`;
	if (base) return base;
	if (pretty) return pretty;
	return "unknown";
}

/**
 * Parse stdout produced by `SSH_PROBE_REMOTE_COMMAND` into a structured `SshProbeSnapshot`.
 */
export function parseSshProbeOutput(stdout: string, nowIso?: string): SshProbeSnapshot {
	const fields = new Map<string, string>();
	for (const rawLine of stdout.split(/\r?\n/u)) {
		const line = rawLine.trim();
		if (!line) continue;
		const eqIdx = line.indexOf("=");
		if (eqIdx <= 0) continue;
		const key = line.slice(0, eqIdx).trim();
		const value = line.slice(eqIdx + 1).trim();
		if (value) fields.set(key, value);
	}

	const os = fields.get("OS");
	const arch = fields.get("ARCH");
	const hostname = fields.get("HOST");
	const pretty = fields.get("PRETTY");
	const cpuCores = parsePositiveInt(fields.get("CPUS"));

	const memTotalKb = parsePositiveInt(fields.get("MEM_TOTAL_KB"));
	const memTotalB = parsePositiveInt(fields.get("MEM_TOTAL_B"));
	const memoryTotalBytes = memTotalB ?? (memTotalKb !== undefined ? memTotalKb * 1024 : undefined);

	const memAvailKb = parseNonNegativeInt(fields.get("MEM_AVAIL_KB"));
	const memAvailB = parseNonNegativeInt(fields.get("MEM_AVAIL_B"));
	const memoryAvailableBytes = memAvailB ?? (memAvailKb !== undefined ? memAvailKb * 1024 : undefined);

	let diskTotalBytes: number | undefined;
	let diskAvailableBytes: number | undefined;
	let diskUsedPercent: number | undefined;
	const diskRaw = fields.get("DISK_KB");
	if (diskRaw) {
		const parts = diskRaw.split(/\s+/u);
		const totalKb = parsePositiveInt(parts[0]);
		const availKb = parseNonNegativeInt(parts[1]);
		if (totalKb !== undefined) diskTotalBytes = totalKb * 1024;
		if (availKb !== undefined) diskAvailableBytes = availKb * 1024;
		diskUsedPercent = parsePercent(parts[2]);
	}

	return {
		platform: formatPlatform(os, arch, pretty),
		...(os ? { os } : {}),
		...(arch ? { arch } : {}),
		...(hostname ? { hostname } : {}),
		...(cpuCores !== undefined ? { cpuCores } : {}),
		...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {}),
		...(memoryAvailableBytes !== undefined ? { memoryAvailableBytes } : {}),
		...(diskTotalBytes !== undefined ? { diskTotalBytes } : {}),
		...(diskAvailableBytes !== undefined ? { diskAvailableBytes } : {}),
		...(diskUsedPercent !== undefined ? { diskUsedPercent } : {}),
		probedAt: nowIso ?? new Date().toISOString(),
	};
}

/**
 * Strip newlines, redact obvious secret assignments/flags, and truncate a command preview.
 */
export function sanitizeCommandPreview(command: string, maxLen = 180): string {
	const singleLine = command
		.replaceAll(/[\r\n]+/gu, " ")
		.replaceAll(/\s+/gu, " ")
		.trim();
	const redacted = singleLine
		.replaceAll(PEM_KEY_RE, "[REDACTED]")
		.replaceAll(URL_CRED_RE, "$1[REDACTED]@")
		.replaceAll(SSHPASS_FLAG_RE, "sshpass -p [REDACTED]")
		.replaceAll(BASIC_USER_FLAG_RE, " -u [REDACTED]")
		.replaceAll(SECRET_ASSIGN_RE, "[REDACTED]")
		.replaceAll(SECRET_FLAG_RE, "[REDACTED]")
		.replaceAll(AUTH_HEADER_RE, "$1[REDACTED]")
		.replaceAll(KNOWN_TOKEN_RE, "[REDACTED]")
		.trim();
	if (redacted.length <= maxLen) return redacted;
	if (maxLen <= 3) return redacted.slice(0, Math.max(0, maxLen));
	return `${redacted.slice(0, maxLen - 3)}...`;
}
