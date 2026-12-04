/** Pure contract types for `set_status`; kept free of Pi/typebox imports so `src/lib.ts` stays standalone. */
export const STATUS_PHASES = [
	"planning",
	"literature-search",
	"knowledge-search",
	"web-search",
	"reading",
	"verification",
	"synthesis",
	"deposit",
	"archive",
	"skill-evolution",
	"other",
] as const;

export type StatusPhase = (typeof STATUS_PHASES)[number];
export type StatusKind = "plan" | "update" | "summary";

export interface StatusToolDetails {
	v: 1;
	status: string;
	phase: StatusPhase;
	uiOnly: true;
	kind?: StatusKind;
	detail?: string;
	next?: string;
}
