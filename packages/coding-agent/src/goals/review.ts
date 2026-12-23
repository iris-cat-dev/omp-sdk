import type { AgentEvent, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { type Judge, judgeQuestions } from "@oh-my-pi/pi-ai";
import type { BashToolDetails } from "@oh-my-pi/pi-tui/tools/bash";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";
import { truncateMiddle } from "@oh-my-pi/pi-tui/tools/streaming-output";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";
import { isRecord } from "@oh-my-pi/pi-utils";
import questionFile from "../prompts/judge/goal-completion.json" with { type: "json" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import { summarizeToolArguments } from "../session/exit-diagnostics";
import { takeGoalAcceptance } from "./acceptance";
import type { GoalCompletionReview } from "./runtime";

const questions = judgeQuestions(questionFile);
const MAX_FAILED_REVIEWS = 3;
const REVIEW_TIMEOUT_MS = 60_000;
const MAX_OBSERVATIONS = 20;
const corrections = {
	missing:
		"Recheck the original objective line by line. Finish the missing required work, including any abandoned requirement.",
	unverified:
		"Gather current direct evidence for each required outcome; cite specific results and match each check's scope to the claim.",
	contradicted:
		"Resolve the contradictory result or failed check, then verify the corrected state before resubmitting.",
};

type Observation = { tool: string; target: string; failed: boolean; result: string };
type ToolEvent = Extract<AgentEvent, { type: "tool_execution_start" | "tool_execution_end" }>;

interface ReviewContext {
	judge(): Judge;
	todos: readonly TodoPhase[];
	hasPendingWork(): boolean;
	isCurrent(): boolean;
	obfuscator?: SecretObfuscator;
	signal?: AbortSignal;
}

/** One activation only. Pause, deletion or a session change retires both the
 * evidence and the retry allowance; a transcript can never supply a receipt. */
export class GoalReview {
	readonly #pending = new Map<string, { tool: string; target: string; checkRevision?: number }>();
	readonly #observations: Observation[] = [];
	#accepted = false;
	#revision = 0;
	#failures = 0;

	constructor(
		readonly sessionId: string,
		readonly goalId: string,
		readonly acceptanceCommand?: string,
	) {}

	observe(event: ToolEvent, pendingWork: boolean, obfuscator?: SecretObfuscator): void {
		if (event.toolName === "goal") return;
		// Unknown tools (including eval and nested dispatch) may write. Require
		// the check to be the last operation, never parallel with other work.
		this.#revision++;
		this.#accepted = false;
		if (event.type === "tool_execution_start") {
			const args = isRecord(event.args) ? event.args : undefined;
			const summary = summarizeToolArguments({
				command:
					typeof args?.command === "string" ? (obfuscator?.obfuscate(args.command) ?? args.command) : undefined,
				path: typeof args?.path === "string" ? (obfuscator?.obfuscate(args.path) ?? args.path) : undefined,
			});
			this.#pending.set(event.toolCallId, {
				tool: event.toolName,
				target: summary?.command ?? summary?.path ?? "",
				checkRevision:
					!pendingWork &&
					!this.#pending.size &&
					event.toolName === "bash" &&
					args?.command === this.acceptanceCommand
						? this.#revision
						: undefined,
			});
			return;
		}
		const start = this.#pending.get(event.toolCallId);
		this.#pending.delete(event.toolCallId);
		if (start?.tool !== event.toolName) return;
		const result: AgentToolResult<unknown> = event.result;
		const failed = event.isError === true || result.isError === true;
		if (this.acceptanceCommand && event.toolName === "bash" && result.details) {
			const details = result.details as BashToolDetails;
			const receipt = takeGoalAcceptance(details);
			this.#accepted =
				!failed &&
				start.checkRevision === this.#revision - 1 &&
				!pendingWork &&
				!details.async &&
				!details.service &&
				!details.cancelled &&
				!details.timedOut &&
				(details.exitCode === undefined || details.exitCode === 0) &&
				receipt?.sessionId === this.sessionId &&
				receipt.goalId === this.goalId &&
				receipt.toolCallId === event.toolCallId &&
				receipt.command === this.acceptanceCommand;
		}
		const text = result.content
			.filter(block => block.type === "text")
			.map(block => block.text)
			.join("\n");
		this.#observations.push({
			tool: start.tool,
			target: start.target,
			failed,
			result: truncateMiddle(obfuscator?.obfuscate(text) ?? text, { maxBytes: 1024 }).content,
		});
		if (this.#observations.length > MAX_OBSERVATIONS) this.#observations.shift();
	}

	async review(goal: Goal, evidence: string | undefined, context: ReviewContext): Promise<GoalCompletionReview> {
		const { signal } = context;
		signal?.throwIfAborted();
		const revision = this.#revision;
		const isCurrent = () => revision === this.#revision && !signal?.aborted && context.isCurrent();
		const reject = (reason: string, unavailable = false): GoalCompletionReview => {
			const pause = unavailable || ++this.#failures >= MAX_FAILED_REVIEWS;
			return {
				approved: false,
				reason: pause
					? `Goal review stopped. ${reason} Wait for the user to resume.`
					: `Goal not complete. ${reason}`,
				unavailable: pause,
				isCurrent,
			};
		};
		if (!isCurrent() || this.goalId !== goal.id || this.acceptanceCommand !== goal.acceptanceCommand) {
			return reject("Goal changed during review.", true);
		}
		if (this.#pending.size || context.hasPendingWork()) {
			return reject("Wait for outstanding tools and background work, then verify the final result.");
		}
		if (this.acceptanceCommand && !this.#accepted) {
			return reject(
				"Run the exact acceptance command as the sole foreground bash call in the default working directory after all other tools. It must exit 0. Normal permissions apply.",
			);
		}
		const approval = { approved: true, isCurrent: () => isCurrent() && !context.hasPendingWork() };
		if (!goal.reviewCompletion) return approval;
		const submission = evidence?.trim();
		if (!submission) return reject("Provide evidence mapping every required outcome to concrete, current results.");
		const todos = context.todos.flatMap(phase => phase.tasks.map(({ status, content }) => ({ status, content })));
		const open = todos.find(task => task.status !== "completed" && task.status !== "abandoned");
		if (open) return reject(`Resolve outstanding todos or reconcile stale items, starting with: ${open.content}`);
		const state = {
			objective: goal.objective,
			submission,
			todos,
			recentObservations: this.#observations,
			passedAcceptanceCommand: this.acceptanceCommand ?? null,
		};
		try {
			const timeout = AbortSignal.timeout(REVIEW_TIMEOUT_MS);
			const { answers } = await context
				.judge()
				.judge(
					{ state: context.obfuscator?.obfuscateObject(state) ?? state, questions },
					{ signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
				);
			signal?.throwIfAborted();
			timeout.throwIfAborted();
			const choice = answers.completion.choice;
			if (choice === "contradicted") {
				const failure = this.#observations.findLast(observation => observation.failed);
				if (failure) return reject(`${corrections[choice]} Last failed tool: ${failure.tool} ${failure.target}.`);
			}
			if (choice !== "complete") return reject(corrections[choice]);
			return approval;
		} catch {
			signal?.throwIfAborted();
			return reject("Independent completion review unavailable; check judge configuration and access.", true);
		}
	}
}
