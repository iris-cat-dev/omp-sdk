import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import { runtime } from "@oh-my-pi/pi-utils/runtime";
import type { Goal, GoalStatus, GoalStopReason } from "@oh-my-pi/pi-tui/tools/goal";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";
import type { UsageStatistics } from "../session/session-entries";

export interface GoalModeState {
	enabled: boolean;
	mode: "active" | "exiting";
	reason?: "completed";
	goal: Goal;
}

export type GoalRuntimeEvent =
	| { type: "goal_updated"; goal: Goal | null; state?: GoalModeState }
	| { type: "goal_continuation_requested"; prompt: string };

export type GoalTokenUsage = Pick<UsageStatistics, "input" | "output" | "cacheRead" | "cacheWrite">;

export type GoalBudgetSteering = "allowed" | "suppressed";
export type GoalTerminalMetricEmission = "emit" | "suppress";

function isHiddenGoalInstruction(message: AgentMessage): boolean {
	return (
		message.role === "custom" &&
		message.display === false &&
		(message.customType === "goal-mode-context" ||
			message.customType === "goal-continuation" ||
			message.customType === "goal-budget-limit")
	);
}

/** When Goals are disabled, do not feed historical Goal instructions back to the model. */
export function withoutHiddenGoalInstructions(messages: AgentMessage[]): AgentMessage[] {
	const first = messages.findIndex(isHiddenGoalInstruction);
	if (first < 0) return messages;
	const kept = messages.slice(0, first);
	for (let index = first + 1; index < messages.length; index++) {
		if (!isHiddenGoalInstruction(messages[index])) kept.push(messages[index]);
	}
	return kept;
}

/** Legacy token-only goals keep the TUI's steer-and-report budget behavior. */
export function isGuardedGoal(goal: Goal): boolean {
	return (
		goal.reviewCompletion === true ||
		goal.acceptanceCommand !== undefined ||
		goal.maxIterations !== undefined ||
		goal.timeBudgetSeconds !== undefined
	);
}

export function isGoalLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const statuses: Record<GoalStatus, true> = {
	active: true,
	paused: true,
	complete: true,
	"budget-limited": true,
	dropped: true,
};
const stopReasons: Record<GoalStopReason, true> = {
	iterations: true,
	time: true,
	tokens: true,
	blocked: true,
	"no-progress": true,
	"review-failed": true,
	error: true,
};

/** Rebuild a persisted goal from `mode_change` data; undefined when the record is malformed. */
export function goalFromModeData(modeData: Record<string, unknown> | undefined): Goal | undefined {
	const goal = modeData?.goal;
	if (!goal || typeof goal !== "object") return undefined;
	const value = goal as Record<string, unknown>;
	if (
		typeof value.id !== "string" ||
		typeof value.objective !== "string" ||
		typeof value.status !== "string" ||
		!Object.hasOwn(statuses, value.status) ||
		(value.stopReason !== undefined &&
			(typeof value.stopReason !== "string" || !Object.hasOwn(stopReasons, value.stopReason))) ||
		(value.reviewCompletion !== undefined && typeof value.reviewCompletion !== "boolean") ||
		(value.acceptanceCommand !== undefined &&
			(typeof value.acceptanceCommand !== "string" || !value.acceptanceCommand.trim())) ||
		(value.maxIterations !== undefined && !isGoalLimit(value.maxIterations)) ||
		(value.timeBudgetSeconds !== undefined && !isGoalLimit(value.timeBudgetSeconds)) ||
		(value.tokenBudget !== undefined && !isGoalLimit(value.tokenBudget)) ||
		(value.iterations !== undefined &&
			(typeof value.iterations !== "number" || !Number.isSafeInteger(value.iterations) || value.iterations < 0)) ||
		typeof value.tokensUsed !== "number" ||
		!Number.isSafeInteger(value.tokensUsed) ||
		value.tokensUsed < 0 ||
		typeof value.timeUsedSeconds !== "number" ||
		!Number.isFinite(value.timeUsedSeconds) ||
		value.timeUsedSeconds < 0 ||
		typeof value.createdAt !== "number" ||
		!Number.isFinite(value.createdAt) ||
		typeof value.updatedAt !== "number" ||
		!Number.isFinite(value.updatedAt)
	) {
		return undefined;
	}
	return {
		id: value.id,
		objective: value.objective,
		status: value.status as GoalStatus,
		stopReason: value.stopReason as GoalStopReason | undefined,
		reviewCompletion: value.reviewCompletion,
		acceptanceCommand: value.acceptanceCommand?.trim(),
		iterations: value.iterations,
		maxIterations: value.maxIterations,
		timeBudgetSeconds: value.timeBudgetSeconds,
		tokenBudget: value.tokenBudget,
		tokensUsed: value.tokensUsed,
		timeUsedSeconds: value.timeUsedSeconds,
		createdAt: value.createdAt,
		updatedAt: value.updatedAt,
	};
}

/**
 * Digest of a turn's tool calls and results. Two continuation turns with the same
 * (or empty) activity made no progress, so automatic continuation stops.
 */
export function goalContinuationActivity(messages: readonly AgentMessage[], ignoreBookkeeping = false): string {
	const digests: string[] = [];
	const record = (value: unknown): void => {
		const serialized = stableStringifyJson(value);
		digests.push(`${serialized.length}:${runtime.hash(serialized).toString(16)}`);
	};
	for (const message of messages) {
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type !== "toolCall" || (ignoreBookkeeping && block.name === "goal")) continue;
				if (ignoreBookkeeping && typeof block.arguments?.[INTENT_FIELD] === "string") {
					// Merely rephrasing an action's intent does not make the repeated call new work.
					const { [INTENT_FIELD]: _intent, ...args } = block.arguments;
					record(["call", block.name, args]);
				} else {
					record(["call", block.name, block.arguments]);
				}
			}
		} else if (message.role === "toolResult" && !(ignoreBookkeeping && message.toolName === "goal")) {
			record(["result", message.toolName, message.content, message.isError === true]);
		}
	}
	return digests.join(":");
}
