const OK = new Set([
	"verified",
	"saved",
	"reused",
	"both-verified",
	"attachment-indexed-not-read",
	"applied",
	"written",
	"note-written",
	"summary-written",
	"explainer-archived",
	"setup-complete",
	"已保存",
	"archived",
	"found",
	"ready",
]);
const ERROR = new Set([
	"failed",
	"identity-mismatch",
	"missing",
	"blocked",
	"cancelled",
	"not-found",
	"error",
]);
const MUTED = new Set(["unknown", "unavailable", "pending"]);

export function receiptTone(status: string) {
	if (OK.has(status)) return "ok";
	if (ERROR.has(status)) return "error";
	if (MUTED.has(status)) return "muted";
	return "warn";
}
