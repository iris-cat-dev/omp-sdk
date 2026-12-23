import { type } from "@oh-my-pi/omptype";
import type {
	AgentTool,
	AgentToolContext,
	AgentToolResult,
	AgentToolUpdateCallback,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";

import { prompt } from "@oh-my-pi/pi-utils";

import goalDescription from "../../prompts/tools/goal.md" with { type: "text" };

import type { ToolSession } from "../../tools";

import { ToolError } from "@oh-my-pi/pi-tui/tools/tool-errors";

import { completionBudgetReport, remainingTokens } from "../runtime";
import { isGuardedGoal } from "../state";
import type { Goal, GoalToolDetails } from "@oh-my-pi/pi-tui/tools/goal";

const goalSchema = type({
	op: type("'create' | 'get' | 'complete' | 'resume' | 'drop'").describe("goal operation"),
	"objective?": type("string").describe("goal objective"),
	"token_budget?": type("number.integer").describe("token budget"),
	"evidence?": type("string").describe("Concrete evidence for each required outcome when completing a reviewed goal"),
});

export type GoalToolInput = typeof goalSchema.infer;

export interface GoalToolResponse {
	goal: Goal | null;
	remainingTokens: number | null;
	completionBudgetReport: string | null;
}

export function buildGoalToolResponse(
	goal: Goal | null | undefined,
	options?: { includeCompletionReport?: boolean },
): GoalToolResponse {
	const resolvedGoal = goal ?? null;
	return {
		goal: resolvedGoal,
		remainingTokens: remainingTokens(resolvedGoal),
		completionBudgetReport:
			options?.includeCompletionReport && resolvedGoal?.status === "complete"
				? completionBudgetReport(resolvedGoal)
				: null,
	};
}

function validateCreateParams(params: GoalToolInput): { objective: string; tokenBudget?: number } {
	const objective = params.objective?.trim();
	if (!objective) {
		throw new ToolError("objective is required when op=create");
	}
	const tokenBudget = params.token_budget;
	if (tokenBudget !== undefined && (!Number.isInteger(tokenBudget) || tokenBudget <= 0)) {
		throw new ToolError("token_budget must be a positive integer when provided");
	}
	return { objective, tokenBudget };
}

export class GoalTool implements AgentTool<typeof goalSchema, GoalToolDetails> {
	readonly name = "goal";
	/** Goal ops touch only session state: `get` reads it; the rest change the goal, so `always-ask` still prompts. */
	readonly approval = (args: unknown): ToolTier =>
		args !== null && typeof args === "object" && "op" in args && args.op === "get" ? "read" : "write";
	readonly label = "Goal";
	readonly description = prompt.render(goalDescription);
	readonly parameters = goalSchema;
	readonly strict = true;
	readonly intent = "omit" as const;
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	async execute(
		toolCallId: string,
		params: GoalToolInput,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<GoalToolDetails>,
		context?: AgentToolContext,
	): Promise<AgentToolResult<GoalToolDetails>> {
		const runtime = this.#session.getGoalRuntime?.();
		if (!runtime) {
			throw new ToolError("Goal mode is not active.");
		}
		signal?.throwIfAborted();
		const state = params.op === "get" || params.op === "complete" ? this.#session.getGoalModeState?.() : undefined;
		if (params.op === "complete" && state && isGuardedGoal(state.goal)) {
			const call = context?.toolCall;
			if (call && (call.total !== 1 || call.toolCalls[0]?.name !== "goal" || call.toolCalls[0].id !== toolCallId)) {
				throw new ToolError("Submit goal completion directly as the only tool call after all other work.");
			}
		}

		let response: GoalToolResponse;
		if (params.op === "create") {
			if (this.#session.isToolActive?.("goal") === false) throw new ToolError("Goal mode is not active.");
			const created = await runtime.createGoal(validateCreateParams(params), { fromTool: true });
			response = buildGoalToolResponse(created.goal);
		} else if (params.op === "get") {
			response = buildGoalToolResponse(state?.goal ?? null);
		} else if (params.op === "resume") {
			const resumed = await runtime.resumeGoal({ fromTool: true });
			response = buildGoalToolResponse(resumed.goal);
		} else if (params.op === "drop") {
			const dropped = await runtime.dropGoal({ fromTool: true });
			response = buildGoalToolResponse(dropped ?? null);
		} else {
			const completed = await runtime.completeGoalFromTool(params.evidence, signal);
			response = buildGoalToolResponse(completed, { includeCompletionReport: true });
		}
		let text: string;
		if (response.goal) {
			text = `Goal: ${response.goal.objective}\nStatus: ${response.goal.status}\nTokens: ${response.goal.tokensUsed} used`;
			if (response.goal.tokenBudget !== undefined) {
				text += ` / ${response.goal.tokenBudget} budget`;
			}
			if (response.remainingTokens !== null) {
				text += `\nRemaining tokens: ${response.remainingTokens}`;
			}
			if (params.op === "get" && response.goal.reviewCompletion) {
				text += "\nCompletion requires independent review of your evidence.";
			}
			if (params.op === "get" && response.goal.acceptanceCommand) {
				text += `\nRequired foreground bash command (normal permissions apply): ${response.goal.acceptanceCommand}`;
			}
			if (response.completionBudgetReport) {
				text += `\n\n${response.completionBudgetReport}`;
			}
		} else {
			text = "No active goal.";
		}
		return {
			content: [{ type: "text", text }],
			details: {
				op: params.op,
				goal: response.goal,
				remainingTokens: response.remainingTokens,
				completionBudgetReport: response.completionBudgetReport,
			},
		};
	}
}
