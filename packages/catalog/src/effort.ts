/** User-facing reasoning depths and the explicit opt-in persistent mode. */
export const enum Effort {
	Minimal = "minimal",
	Low = "low",
	Medium = "medium",
	High = "high",
	XHigh = "xhigh",
	Max = "max",
	Persistent = "persistent",
}

/** Reasoning depths usable in budgets, routing, and automatic selection. */
export type StandardEffort = Exclude<Effort, Effort.Persistent>;

export const STANDARD_EFFORTS: readonly StandardEffort[] = [
	Effort.Minimal,
	Effort.Low,
	Effort.Medium,
	Effort.High,
	Effort.XHigh,
	Effort.Max,
];

/** All explicit selectors in display order; persistent is not a reasoning depth. */
export const THINKING_EFFORTS: readonly Effort[] = [...STANDARD_EFFORTS, Effort.Persistent];
