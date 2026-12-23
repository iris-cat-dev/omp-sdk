import type { BashToolDetails } from "@oh-my-pi/pi-tui/tools/bash";

export interface GoalAcceptance {
	sessionId: string;
	goalId: string;
	toolCallId: string;
	command: string;
}

// A normal BashTool result omits exitCode on success. Bind proof to the exact
// object returned by the executor instead of trusting text, JSON or a replay.
const receipts = new WeakMap<BashToolDetails, GoalAcceptance>();

export function recordGoalAcceptance(details: BashToolDetails, receipt: GoalAcceptance): void {
	receipts.set(details, receipt);
}

export function takeGoalAcceptance(details: BashToolDetails): GoalAcceptance | undefined {
	const receipt = receipts.get(details);
	if (receipt) receipts.delete(details);
	return receipt;
}
