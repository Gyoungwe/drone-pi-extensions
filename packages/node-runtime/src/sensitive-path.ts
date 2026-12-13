const SENSITIVE_SYSTEM_ROOTS = [
	"/etc",
	"/private/etc",
	"/var/run",
	"/private/var/run",
	"/proc",
	"/sys",
	"/dev",
	"/system",
	"/library/keychains",
];
const SENSITIVE_HOME_REL_PATHS = [
	".ssh",
	".aws",
	".gnupg",
	".config",
	".kube",
	".docker",
	".netrc",
	".npmrc",
	"Library/Keychains",
	".pi/agent/auth.json",
];
const WINDOWS_SENSITIVE_ROOT_RE = /^[a-z]:\/(?:windows|programdata)(?:\/|$)/iu;

function normalizePosixLower(pathValue: string): string {
	return pathValue.replaceAll("\\", "/").replace(/\/+$/u, "").toLowerCase();
}

export function isSensitivePath(realPath: string, canonicalHome: string): boolean {
	const target = normalizePosixLower(realPath);
	const within = (root: string) => target === root || target.startsWith(`${root}/`);
	const home = normalizePosixLower(canonicalHome);
	return (
		WINDOWS_SENSITIVE_ROOT_RE.test(target) ||
		SENSITIVE_SYSTEM_ROOTS.some(within) ||
		SENSITIVE_HOME_REL_PATHS.some((rel) => within(`${home}/${rel.toLowerCase()}`))
	);
}
