import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Goal, GoalStopReason } from "@oh-my-pi/pi-tui/tools/goal";
import { escapeXmlText, logger, prompt, Snowflake } from "@oh-my-pi/pi-utils";
import goalBudgetLimitPrompt from "../prompts/goals/goal-budget-limit.md" with { type: "text" };
import goalContinuationPrompt from "../prompts/goals/goal-continuation.md" with { type: "text" };
import goalModeActivePrompt from "../prompts/goals/goal-mode-active.md" with { type: "text" };
import {
	type GoalBudgetSteering,
	type GoalModeState,
	type GoalRuntimeEvent,
	type GoalTokenUsage,
	goalContinuationActivity,
	isGoalLimit,
	isGuardedGoal,
} from "./state";

export type GoalCreateInput = Pick<
	Goal,
	"objective" | "tokenBudget" | "maxIterations" | "timeBudgetSeconds" | "acceptanceCommand" | "reviewCompletion"
>;

export interface GoalCompletionReview {
	approved: boolean;
	reason?: string;
	unavailable?: boolean;
	/** Evidence can become stale while the reviewer is deliberating. */
	isCurrent?: () => boolean;
}

export interface GoalRuntimeHost {
	getState(): GoalModeState | undefined;
	setState(state: GoalModeState | undefined): void;
	getCurrentUsage(): GoalTokenUsage;
	reviewCompletion?(goal: Goal, evidence?: string, signal?: AbortSignal): Promise<GoalCompletionReview>;
	/** Explicit host starts re-arm a previous interruption; restores and automatic continuations do not. */
	onOperatorStart?(): void;
	/** Signal the live agent without waiting for agent_end (which itself flushes accounting). */
	stopRun?(): void;
	emit(event: GoalRuntimeEvent): void | Promise<void>;
	persist(mode: "goal" | "goal_paused" | "none", state?: GoalModeState): void;
	sendHiddenMessage(message: {
		customType: string;
		content: string;
		deliverAs?: "steer" | "followUp" | "nextTurn";
	}): Promise<void>;
	now?(): number;
}

export interface GoalTurnSnapshot {
	turnId: string;
	baselineUsage: GoalTokenUsage;
	activeGoalId?: string;
}

export interface GoalWallClockSnapshot {
	lastAccountedAt: number;
	activeGoalId?: string;
}

export interface GoalRuntimeSnapshot {
	turnSnapshot?: GoalTurnSnapshot;
	wallClock: GoalWallClockSnapshot;
	budgetReportedFor?: string;
}

export type GoalPromptKind = "active" | "continuation" | "budget-limit";

function cloneGoal(goal: Goal): Goal {
	return { ...goal };
}

function cloneState(state: GoalModeState): GoalModeState {
	return { ...state, goal: cloneGoal(state.goal) };
}

function budgetValue(goal: Goal): string {
	return goal.tokenBudget === undefined ? "none" : String(goal.tokenBudget);
}

function remainingValue(goal: Goal): string {
	return goal.tokenBudget === undefined ? "unbounded" : String(Math.max(0, goal.tokenBudget - goal.tokensUsed));
}

export function remainingTokens(goal: Goal | null | undefined): number | null {
	if (!goal || goal.tokenBudget === undefined) return null;
	return Math.max(0, goal.tokenBudget - goal.tokensUsed);
}

export function renderTrustedObjective(objective: string): string {
	return `<objective>\n${escapeXmlText(objective)}\n</objective>`;
}

export function goalTokenDelta(current: GoalTokenUsage, baseline: GoalTokenUsage): number {
	// Diverges from codex-rs: codex omits cache creation because its target providers
	// do not bill cache writes distinctly through the token-usage stream. Pi receives
	// cacheWrite separately on Anthropic/Bedrock; rotating a 1h ephemeral cache or
	// re-anchoring a changed system prompt can write 100K+ tokens, which the goal
	// budget must account for. cacheRead is excluded because it is reused prefix,
	// not new work consumed by the goal.
	return (
		Math.max(0, current.input - baseline.input) +
		Math.max(0, current.cacheWrite - baseline.cacheWrite) +
		Math.max(0, current.output - baseline.output)
	);
}

export function renderGoalPrompt(kind: GoalPromptKind, goal: Goal): string {
	const template =
		kind === "active"
			? goalModeActivePrompt
			: kind === "continuation"
				? goalContinuationPrompt
				: goalBudgetLimitPrompt;
	return prompt.render(template, {
		objective: escapeXmlText(goal.objective),
		reviewCompletion: goal.reviewCompletion === true,
		acceptanceCommand: goal.acceptanceCommand && escapeXmlText(goal.acceptanceCommand),
		iterations: goal.iterations,
		maxIterations: goal.maxIterations,
		timeBudgetSeconds: goal.timeBudgetSeconds,
		tokensUsed: String(goal.tokensUsed),
		tokenBudget: budgetValue(goal),
		remainingTokens: remainingValue(goal),
		timeUsedSeconds: String(goal.timeUsedSeconds),
	});
}

export function completionBudgetReport(goal: Goal): string | null {
	const parts: string[] = [];
	if (goal.tokenBudget !== undefined) {
		parts.push(`tokens used: ${goal.tokensUsed} of ${goal.tokenBudget}`);
	}
	if (goal.timeUsedSeconds > 0) {
		parts.push(`time used: ${goal.timeUsedSeconds} seconds`);
	}
	if (parts.length === 0) return null;
	return `Goal achieved. Report final budget usage to the user: ${parts.join("; ")}.`;
}

function validateTokenBudget(tokenBudget: number | undefined): void {
	if (tokenBudget !== undefined && !isGoalLimit(tokenBudget)) {
		throw new Error("goal token_budget must be a positive safe integer when provided");
	}
}

function validateGoalInput(input: GoalCreateInput): void {
	if (typeof input.objective !== "string" || !input.objective.trim()) {
		throw new Error("objective is required when creating a goal");
	}
	validateTokenBudget(input.tokenBudget);
	if (input.maxIterations !== undefined && !isGoalLimit(input.maxIterations)) {
		throw new Error("goal max_iterations must be a positive safe integer when provided");
	}
	if (input.timeBudgetSeconds !== undefined && !isGoalLimit(input.timeBudgetSeconds)) {
		throw new Error("goal time_budget_seconds must be a positive safe integer when provided");
	}
	if (input.reviewCompletion !== undefined && typeof input.reviewCompletion !== "boolean") {
		throw new Error("goal review_completion must be a boolean when provided");
	}
	if (
		input.acceptanceCommand !== undefined &&
		(typeof input.acceptanceCommand !== "string" || !input.acceptanceCommand.trim())
	) {
		throw new Error("goal acceptance_command must be a nonblank string when provided");
	}
}

/** The last allowed iteration can still finish, including its completion review. */
function exhaustedLimit(goal: Goal, betweenRuns: boolean): "tokens" | "time" | "iterations" | undefined {
	if (goal.tokenBudget !== undefined && goal.tokensUsed >= goal.tokenBudget) return "tokens";
	if (goal.timeBudgetSeconds !== undefined && goal.timeUsedSeconds >= goal.timeBudgetSeconds) return "time";
	if (betweenRuns && goal.maxIterations !== undefined && (goal.iterations ?? 0) >= goal.maxIterations) {
		return "iterations";
	}
	return undefined;
}

function isAccountingStatus(goal: Goal): boolean {
	return goal.status === "active" || goal.status === "budget-limited";
}

// Both Node and Bun turn larger delays into a near-immediate timeout.
const MAX_TIMER_MS = 2_147_483_647;

export class GoalRuntime {
	readonly #host: GoalRuntimeHost;
	#turnSnapshot: GoalTurnSnapshot | undefined;
	#wallClock: GoalWallClockSnapshot;
	#budgetReportedFor: string | undefined;
	#accountingTail: Promise<void> = Promise.resolve();
	#stopRunOnUnlock = false;
	#activation = 0;
	#deadlineTimer: NodeJS.Timeout | undefined;
	#lastToolActivity: string | undefined;
	#sameToolTurns = 0;

	constructor(host: GoalRuntimeHost) {
		this.#host = host;
		this.#wallClock = { lastAccountedAt: this.#now() };
	}

	get snapshot(): GoalRuntimeSnapshot {
		return {
			turnSnapshot: this.#turnSnapshot
				? { ...this.#turnSnapshot, baselineUsage: { ...this.#turnSnapshot.baselineUsage } }
				: undefined,
			wallClock: { ...this.#wallClock },
			budgetReportedFor: this.#budgetReportedFor,
		};
	}

	#now(): number {
		return this.#host.now?.() ?? Date.now();
	}

	#hasAccountingState(): boolean {
		const state = this.#host.getState();
		return Boolean(state?.enabled && isAccountingStatus(state.goal));
	}

	async #withAccounting<T>(fn: () => Promise<T> | T): Promise<T> {
		const previous = this.#accountingTail;
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#accountingTail = previous.then(
			() => promise,
			() => promise,
		);
		await previous.catch(() => {});
		try {
			return await fn();
		} finally {
			resolve();
			if (this.#stopRunOnUnlock) {
				this.#stopRunOnUnlock = false;
				this.#host.stopRun?.();
			}
		}
	}

	#getStateClone(): GoalModeState | undefined {
		const state = this.#host.getState();
		return state ? cloneState(state) : undefined;
	}

	async #commitState(
		state: GoalModeState | undefined,
		options?: { persist?: "goal" | "goal_paused" | "none"; emit?: boolean },
	): Promise<void> {
		this.#host.setState(state ? cloneState(state) : undefined);
		if (options?.persist) {
			this.#host.persist(options.persist, state);
		}
		if (options?.emit !== false) {
			await this.#host.emit({ type: "goal_updated", goal: state ? cloneGoal(state.goal) : null, state });
		}
	}

	/** An in-flight model call or tool may never reach another accounting checkpoint. */
	#armDeadline(goal: Goal): void {
		clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = undefined;
		if (goal.timeBudgetSeconds === undefined) return;
		const activation = this.#activation;
		const remaining =
			(goal.timeBudgetSeconds - goal.timeUsedSeconds) * 1000 - (this.#now() - this.#wallClock.lastAccountedAt);
		this.#deadlineTimer = setTimeout(
			() => {
				void this.#withAccounting(async () => {
					if (activation !== this.#activation) return;
					await this.#flushUsageLocked("suppressed");
					// A clamped or early timer must wait out the actual remaining budget.
					const state = this.#host.getState();
					if (activation === this.#activation && state?.enabled) this.#armDeadline(state.goal);
				}).catch(error => logger.warn("Goal deadline accounting failed", { error: String(error) }));
			},
			Math.max(0, Math.min(remaining, MAX_TIMER_MS)),
		);
		this.#deadlineTimer.unref();
	}

	#markActiveAccounting(goal: Goal, resetWallClock = false): void {
		this.#activation++;
		if (resetWallClock || this.#wallClock.activeGoalId !== goal.id) {
			this.#wallClock = { lastAccountedAt: this.#now(), activeGoalId: goal.id };
		}
		this.#armDeadline(goal);
		if (this.#turnSnapshot) {
			this.#turnSnapshot.activeGoalId = goal.id;
			this.#turnSnapshot.baselineUsage = { ...this.#host.getCurrentUsage() };
		}
	}

	#clearActiveAccounting(): void {
		this.#activation++;
		clearTimeout(this.#deadlineTimer);
		this.#deadlineTimer = undefined;
		this.#wallClock = { lastAccountedAt: this.#now() };
		if (this.#turnSnapshot) {
			this.#turnSnapshot.activeGoalId = undefined;
		}
	}

	async #stopGuardedGoal(state: GoalModeState, reason?: GoalStopReason): Promise<void> {
		state.enabled = false;
		state.goal.status =
			reason === "tokens" || reason === "time" || reason === "iterations" ? "budget-limited" : "paused";
		state.goal.stopReason = reason;
		state.goal.updatedAt = this.#now();
		this.#stopRunOnUnlock = this.#turnSnapshot?.activeGoalId === state.goal.id;
		this.#clearActiveAccounting();
		this.#budgetReportedFor = undefined;
		await this.#commitState(state, { persist: "goal_paused" });
	}

	clearAccounting(): void {
		this.#turnSnapshot = undefined;
		this.#clearActiveAccounting();
		this.#budgetReportedFor = undefined;
	}

	/** An iteration is one agent run, not each model/tool exchange inside it. */
	async onAgentStart(): Promise<void> {
		const initial = this.#host.getState();
		if (!initial?.enabled || !isGuardedGoal(initial.goal)) return;
		this.#lastToolActivity = undefined;
		this.#sameToolTurns = 0;
		await this.#withAccounting(async () => {
			await this.#flushUsageLocked("suppressed", undefined, false, true);
			const state = this.#getStateClone();
			if (!state?.enabled || state.goal.id !== initial.goal.id || state.goal.status !== "active") return;
			state.goal.iterations = (state.goal.iterations ?? 0) + 1;
			state.goal.updatedAt = this.#now();
			await this.#commitState(state, { persist: "goal" });
		});
	}

	onTurnStart(turnId: string, baselineUsage: GoalTokenUsage): void {
		this.#turnSnapshot = { turnId, baselineUsage: { ...baselineUsage } };
		const state = this.#host.getState();
		if (state?.enabled && isAccountingStatus(state.goal)) {
			this.#turnSnapshot.activeGoalId = state.goal.id;
			if (this.#wallClock.activeGoalId !== state.goal.id) {
				this.#wallClock = { lastAccountedAt: this.#now(), activeGoalId: state.goal.id };
				this.#armDeadline(state.goal);
			}
		}
	}

	/** Awaited by the agent loop before another model call, unlike display events. */
	async onTurnEnd(message: AgentMessage, toolResults: readonly AgentMessage[]): Promise<void> {
		const initial = this.#host.getState();
		if (!initial?.enabled || !isGuardedGoal(initial.goal)) return;
		await this.#withAccounting(async () => {
			await this.#flushUsageLocked("suppressed");
			const state = this.#host.getState();
			if (!state?.enabled || state.goal.id !== initial.goal.id || message.role !== "assistant") return;
			if (!message.content.some(block => block.type === "toolCall")) return;
			// Goal status, usage and completion evidence change on each query. None
			// of those changes is work, even if the model varies its arguments.
			const activity = goalContinuationActivity([message, ...toolResults], true);
			this.#sameToolTurns = activity === this.#lastToolActivity ? this.#sameToolTurns + 1 : 1;
			this.#lastToolActivity = activity;
			if (this.#sameToolTurns >= 3) await this.#stopGuardedGoal(cloneState(state), "no-progress");
		});
	}

	async onToolCompleted(toolName: string): Promise<void> {
		if (toolName === "goal") return;
		if (!this.#hasAccountingState()) return;
		await this.flushUsage("allowed");
	}

	async onGoalToolCompleted(): Promise<void> {
		if (!this.#hasAccountingState()) return;
		await this.flushUsage("suppressed");
	}

	/**
	 * `currentUsage` may be a thunk: it is read synchronously (before any await)
	 * only when goal accounting is active, so idle sessions skip the usage walk.
	 */
	async onAgentEnd(options?: {
		turnCompleted?: boolean;
		currentUsage?: GoalTokenUsage | (() => GoalTokenUsage);
	}): Promise<void> {
		if (!this.#hasAccountingState()) {
			this.#turnSnapshot = undefined;
			return;
		}
		const currentUsage = options?.currentUsage;
		const totals = typeof currentUsage === "function" ? currentUsage() : currentUsage;
		await this.#withAccounting(() => this.#flushUsageLocked("suppressed", totals, false, true));
		this.#turnSnapshot = undefined;
	}

	async onTaskAborted(options?: { reason?: "interrupted" | "internal" }): Promise<void> {
		const state = this.#host.getState();
		const needsAccounting = state?.enabled && isAccountingStatus(state.goal);
		const needsPause = options?.reason === "interrupted" && state?.enabled && state.goal.status === "active";
		if (!needsAccounting && !needsPause) {
			this.#turnSnapshot = undefined;
			return;
		}
		await this.#withAccounting(async () => {
			await this.#flushUsageLocked("suppressed", undefined, options?.reason === "internal", true);
			this.#turnSnapshot = undefined;
			if (options?.reason !== "interrupted") return;
			const cloned = this.#getStateClone();
			if (!cloned?.enabled || cloned.goal.status !== "active") return;
			cloned.enabled = false;
			cloned.goal.status = "paused";
			cloned.goal.updatedAt = this.#now();
			this.#clearActiveAccounting();
			this.#budgetReportedFor = undefined;
			await this.#commitState(cloned, { persist: "goal_paused" });
		});
	}

	async onThreadResumed(options?: { preserveActiveGoal?: boolean }): Promise<GoalModeState | undefined> {
		const state = this.#getStateClone();
		if (!state) return undefined;
		if (isGuardedGoal(state.goal) && state.goal.status === "active") {
			// Opening, switching to or forking a transcript is never consent to
			// start a new billable Desktop run, even within this process.
			this.clearAccounting();
			await this.#stopGuardedGoal(state, exhaustedLimit(state.goal, true));
			return state;
		}
		if (options?.preserveActiveGoal && state.enabled && state.goal.status === "active") {
			this.#markActiveAccounting(state.goal, true);
			await this.#commitState(state, { emit: true });
			return state;
		}
		if (state.goal.status === "active") {
			state.enabled = false;
			state.goal.status = "paused";
			state.goal.updatedAt = this.#now();
			this.#clearActiveAccounting();
			this.#budgetReportedFor = undefined;
			await this.#commitState(state, { persist: "goal_paused" });
			return state;
		}
		if (state.enabled && isAccountingStatus(state.goal)) {
			this.#markActiveAccounting(state.goal);
		} else {
			this.#clearActiveAccounting();
		}
		await this.#commitState(state, { emit: true });
		return state;
	}

	async onBudgetMutated(newBudget: number | undefined): Promise<GoalModeState | undefined> {
		validateTokenBudget(newBudget);
		return await this.#withAccounting(async () => {
			const current = this.#host.getState();
			if (current && isGuardedGoal(current.goal)) throw new Error("Drop the goal before changing its limits.");
			this.#budgetReportedFor = undefined;
			await this.#flushUsageLocked("suppressed");
			const state = this.#getStateClone();
			if (!state?.goal) return undefined;
			state.goal.tokenBudget = newBudget;
			state.goal.updatedAt = this.#now();
			let shouldSteer = false;
			if (newBudget !== undefined && state.goal.tokensUsed >= newBudget) {
				if (state.goal.status === "active") {
					state.goal.status = "budget-limited";
					shouldSteer = true;
				}
			} else if (state.goal.status === "budget-limited") {
				state.goal.status = "active";
				state.enabled = true;
				this.#markActiveAccounting(state.goal);
			}
			await this.#commitState(state, { persist: state.enabled ? "goal" : "goal_paused" });
			if (shouldSteer) {
				await this.#sendBudgetLimitSteer(state.goal);
			}
			return state;
		});
	}

	/** `currentUsage` defaults to the host's live totals, read only once a token delta is needed. */
	async #flushUsageLocked(
		steering: GoalBudgetSteering,
		currentUsage?: GoalTokenUsage,
		persistWallClock = false,
		betweenRuns = false,
	): Promise<void> {
		const state = this.#getStateClone();
		if (!state?.enabled || !isAccountingStatus(state.goal)) return;
		if (this.#turnSnapshot?.activeGoalId !== state.goal.id && this.#wallClock.activeGoalId !== state.goal.id) return;

		let usage: GoalTokenUsage | undefined;
		let tokenDelta = 0;
		if (this.#turnSnapshot?.activeGoalId === state.goal.id) {
			usage = currentUsage ?? this.#host.getCurrentUsage();
			tokenDelta = goalTokenDelta(usage, this.#turnSnapshot.baselineUsage);
		}
		const wallSeconds =
			this.#wallClock.activeGoalId === state.goal.id
				? Math.max(0, Math.floor((this.#now() - this.#wallClock.lastAccountedAt) / 1000))
				: 0;
		const guarded = isGuardedGoal(state.goal);
		if (tokenDelta <= 0 && wallSeconds <= 0 && !(guarded && exhaustedLimit(state.goal, betweenRuns))) return;

		state.goal.tokensUsed += tokenDelta;
		state.goal.timeUsedSeconds += wallSeconds;
		state.goal.updatedAt = this.#now();
		const reason = guarded && exhaustedLimit(state.goal, betweenRuns);
		if (reason) {
			await this.#stopGuardedGoal(state, reason);
			return;
		}
		const flippedToBudgetLimited =
			state.goal.tokenBudget !== undefined &&
			state.goal.tokensUsed >= state.goal.tokenBudget &&
			state.goal.status === "active";
		if (flippedToBudgetLimited) {
			state.goal.status = "budget-limited";
		}

		if (usage && this.#turnSnapshot?.activeGoalId === state.goal.id) {
			this.#turnSnapshot.baselineUsage = { ...usage };
		}
		if (this.#wallClock.activeGoalId === state.goal.id && wallSeconds > 0) {
			this.#wallClock.lastAccountedAt += wallSeconds * 1000;
		}
		// Persisting wall-clock-only accounting on every tool event bloats /goal sessions with full
		// objective snapshots. Keep normal tool flushes in memory/UI only, but make wall-clock
		// usage durable before internal session switches because the active runtime is leaving.
		const shouldPersistUsage =
			tokenDelta > 0 || flippedToBudgetLimited || ((guarded || persistWallClock) && wallSeconds > 0);
		await this.#commitState(state, { persist: shouldPersistUsage ? "goal" : undefined });

		if (state.goal.status !== "budget-limited") {
			this.#budgetReportedFor = undefined;
		}
		if (steering === "allowed" && flippedToBudgetLimited && this.#budgetReportedFor !== state.goal.id) {
			await this.#sendBudgetLimitSteer(state.goal);
		}
	}

	async flushUsage(steering: GoalBudgetSteering, currentUsage?: GoalTokenUsage): Promise<void> {
		await this.#withAccounting(() => this.#flushUsageLocked(steering, currentUsage));
	}

	#createGoalState(input: GoalCreateInput): GoalModeState {
		const now = this.#now();
		const goal: Goal = {
			id: String(Snowflake.next()),
			objective: input.objective.trim(),
			status: "active",
			tokenBudget: input.tokenBudget,
			timeBudgetSeconds: input.timeBudgetSeconds,
			maxIterations: input.maxIterations,
			acceptanceCommand: input.acceptanceCommand?.trim(),
			reviewCompletion: input.reviewCompletion,
			tokensUsed: 0,
			timeUsedSeconds: 0,
			createdAt: now,
			updatedAt: now,
		};
		if (isGuardedGoal(goal)) goal.iterations = this.#turnSnapshot ? 1 : 0;
		return { enabled: true, mode: "active", goal };
	}

	async createGoal(input: GoalCreateInput, options?: { fromTool?: boolean }): Promise<GoalModeState> {
		validateGoalInput(input);
		return await this.#withAccounting(async () => {
			const existing = this.#host.getState();
			if (options?.fromTool && existing && isGuardedGoal(existing.goal)) {
				throw new Error("Only the host can replace a managed goal.");
			}
			if (existing?.goal && existing.goal.status !== "dropped" && existing.goal.status !== "complete") {
				throw new Error("cannot create a new goal because this session already has a goal");
			}
			const state = this.#createGoalState(input);
			if (isGuardedGoal(state.goal)) this.#host.onOperatorStart?.();
			this.#budgetReportedFor = undefined;
			this.#markActiveAccounting(state.goal);
			await this.#commitState(state, { persist: "goal" });
			return state;
		});
	}

	async replaceGoal(input: GoalCreateInput): Promise<GoalModeState> {
		validateGoalInput(input);
		return await this.#withAccounting(async () => {
			const existing = this.#host.getState();
			if (!existing?.enabled || !isAccountingStatus(existing.goal)) {
				throw new Error("cannot replace goal because no goal is active");
			}
			if (isGuardedGoal(existing.goal)) throw new Error("Drop the goal before replacing its objective.");
			await this.#flushUsageLocked("suppressed");
			const state = this.#createGoalState(input);
			this.#budgetReportedFor = undefined;
			this.#markActiveAccounting(state.goal);
			await this.#commitState(state, { persist: "goal" });
			return state;
		});
	}

	async resumeGoal(options?: { fromTool?: boolean; reviewCompletion?: boolean }): Promise<GoalModeState> {
		return await this.#withAccounting(async () => {
			const state = this.#getStateClone();
			if (!state?.goal) throw new Error("No paused goal.");
			if (state.goal.status === "complete") throw new Error("Goal is already complete.");
			// Hosts may upgrade a paused legacy journal, never turn off review on resume.
			if (options?.reviewCompletion) state.goal.reviewCompletion = true;
			if (isGuardedGoal(state.goal)) {
				if (options?.fromTool) throw new Error("Only the host can resume a managed goal.");
				if (state.goal.status === "budget-limited" || exhaustedLimit(state.goal, true)) {
					throw new Error("Goal budget exhausted. Drop the goal before starting a new one.");
				}
				if (state.goal.status !== "paused") throw new Error("No paused goal.");
				state.goal.stopReason = undefined;
				state.goal.iterations = (state.goal.iterations ?? 0) + (this.#turnSnapshot ? 1 : 0);
				this.#host.onOperatorStart?.();
			}
			state.enabled = true;
			state.mode = "active";
			state.reason = undefined;
			state.goal.status = "active";
			state.goal.updatedAt = this.#now();
			this.#budgetReportedFor = undefined;
			this.#markActiveAccounting(state.goal);
			await this.#commitState(state, { persist: "goal" });
			return state;
		});
	}

	async pauseGoal(reason?: GoalStopReason, expectedId?: string): Promise<GoalModeState | undefined> {
		return await this.#withAccounting(async () => {
			if (expectedId !== undefined && this.#host.getState()?.goal.id !== expectedId) return undefined;
			await this.#flushUsageLocked("suppressed");
			const state = this.#getStateClone();
			if (!state?.goal) return undefined;
			if (isGuardedGoal(state.goal)) {
				if (state.enabled && state.goal.status === "active") {
					await this.#stopGuardedGoal(state, exhaustedLimit(state.goal, true) ?? reason);
				}
				return state;
			}
			state.enabled = false;
			state.mode = "active";
			state.reason = undefined;
			if (state.goal.status === "active" || state.goal.status === "budget-limited") {
				state.goal.status = "paused";
			}
			state.goal.updatedAt = this.#now();
			this.#clearActiveAccounting();
			this.#budgetReportedFor = undefined;
			await this.#commitState(state, { persist: "goal_paused" });
			return state;
		});
	}

	async dropGoal(options?: { fromTool?: boolean }): Promise<Goal | undefined> {
		return await this.#withAccounting(async () => {
			const current = this.#host.getState();
			if (options?.fromTool && current && isGuardedGoal(current.goal)) {
				throw new Error("Only the host can drop a managed goal.");
			}
			await this.#flushUsageLocked("suppressed");
			const state = this.#getStateClone();
			if (!state?.goal) return undefined;
			const dropped = { ...state.goal, status: "dropped" as const, updatedAt: this.#now() };
			if (isGuardedGoal(dropped)) {
				this.#stopRunOnUnlock ||= this.#turnSnapshot?.activeGoalId === dropped.id;
				this.#host.persist("goal_paused", { ...state, enabled: false, goal: dropped });
			}
			this.#clearActiveAccounting();
			this.#budgetReportedFor = undefined;
			await this.#host.emit({
				type: "goal_updated",
				goal: dropped,
				state: { ...state, enabled: false, goal: dropped },
			});
			await this.#commitState(undefined, { persist: "none", emit: false });
			return dropped;
		});
	}

	async completeGoalFromTool(evidence?: string, signal?: AbortSignal): Promise<Goal> {
		const initial = this.#host.getState()?.goal;
		const activation = this.#activation;
		let review: GoalCompletionReview | undefined;
		if (initial?.reviewCompletion || initial?.acceptanceCommand) {
			await this.flushUsage("suppressed");
			const current = this.#host.getState();
			if (
				!current?.enabled ||
				current.goal.id !== initial.id ||
				current.goal.status !== "active" ||
				this.#activation !== activation ||
				signal?.aborted
			) {
				throw new Error("Goal is no longer active.");
			}
			// Never hold accounting or lifecycle operations hostage to a remote judge.
			try {
				review = await this.#host.reviewCompletion?.(cloneGoal(current.goal), evidence, signal);
			} catch (error) {
				review = {
					approved: false,
					unavailable: true,
					reason: error instanceof Error ? error.message : String(error),
				};
			}
		}
		return await this.#withAccounting(async () => {
			await this.#flushUsageLocked("suppressed");
			const state = this.#getStateClone();
			if (!state?.goal) {
				throw new Error("cannot complete goal because no goal is active");
			}
			if (state.goal.status === "complete") {
				throw new Error("goal is already complete");
			}
			if (state.goal.status === "dropped") {
				throw new Error("cannot complete a dropped goal");
			}
			if (signal?.aborted || state.goal.id !== initial?.id || this.#activation !== activation) {
				throw new Error("Goal changed or stopped during completion.");
			}
			if (isGuardedGoal(state.goal) && (!state.enabled || state.goal.status !== "active")) {
				throw new Error("Goal is no longer active.");
			}
			if (state.goal.reviewCompletion || state.goal.acceptanceCommand) {
				if (review?.isCurrent && !review.isCurrent()) throw new Error("Goal evidence changed during review.");
				if (!review || review.unavailable) {
					await this.#stopGuardedGoal(state, "review-failed");
					throw new Error(review?.reason || "Goal completion review unavailable.");
				}
				if (!review.approved) throw new Error(review.reason || "Goal completion has not been verified.");
			}
			state.enabled = false;
			state.goal.status = "complete";
			state.goal.updatedAt = this.#now();
			state.mode = "exiting";
			state.reason = "completed";
			this.#clearActiveAccounting();
			this.#budgetReportedFor = undefined;
			await this.#commitState(state, { persist: "goal" });
			return state.goal;
		});
	}

	buildActivePrompt(): string | undefined {
		const state = this.#host.getState();
		return state?.enabled && state.goal && state.goal.status === "active"
			? renderGoalPrompt("active", state.goal)
			: undefined;
	}

	buildContinuationPrompt(): string | undefined {
		const state = this.#host.getState();
		return state?.enabled && state.goal.status === "active"
			? renderGoalPrompt("continuation", state.goal)
			: undefined;
	}

	async #sendBudgetLimitSteer(goal: Goal): Promise<void> {
		if (this.#budgetReportedFor === goal.id) return;
		this.#budgetReportedFor = goal.id;
		await this.#host.sendHiddenMessage({
			customType: "goal-budget-limit",
			content: renderGoalPrompt("budget-limit", goal),
			deliverAs: "steer",
		});
	}
}
