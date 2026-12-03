export const JOURNALS = ["sessions", "critics", "multipath", "plans", "evaluations", "baselines"] as const;
export type JournalName = (typeof JOURNALS)[number];
