import { describe, expect, it } from "bun:test";
import {
	GoalRuntime,
	type GoalRuntimeHost,
	goalTokenDelta,
	renderGoalPrompt,
	renderTrustedObjective,
} from "@oh-my-pi/pi-coding-agent/goals/runtime";
import type { Goal } from "@oh-my-pi/pi-tui/tools/goal";
import {
	type GoalModeState,
	type GoalRuntimeEvent,
	type GoalTokenUsage,
	goalFromModeData,
} from "@oh-my-pi/pi-coding-agent/goals/state";
import { escapeXmlText } from "@oh-my-pi/pi-utils";

function createUsage(overrides: Partial<GoalTokenUsage> = {}): GoalTokenUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		...overrides,
	};
}

function createGoal(overrides: Partial<Goal> = {}): Goal {
	return {
		id: "goal-1",
		objective: "Ship <fast> & safely",
		status: "active",
		tokenBudget: undefined,
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 0,
		updatedAt: 0,
		...overrides,
	};
}

function cloneGoal(goal: Goal): Goal {
	return { ...goal };
}

function cloneState(state: GoalModeState | undefined): GoalModeState | undefined {
	return state ? { ...state, goal: cloneGoal(state.goal) } : undefined;
}

function cloneEvent(event: GoalRuntimeEvent): GoalRuntimeEvent {
	if (event.type === "goal_updated") {
		return {
			...event,
			goal: event.goal ? cloneGoal(event.goal) : null,
			state: cloneState(event.state),
		};
	}
	return { ...event };
}

function createHarness(
	initial: {
		state?: GoalModeState;
		usage?: GoalTokenUsage;
		now?: number;
		reviewCompletion?: GoalRuntimeHost["reviewCompletion"];
	} = {},
) {
	let state = cloneState(initial.state);
	let usage = createUsage(initial.usage);
	let now = initial.now ?? 0;
	const events: GoalRuntimeEvent[] = [];
	const stops: Array<Goal | undefined> = [];
	const persists: Array<{ mode: "goal" | "goal_paused" | "none"; state?: GoalModeState }> = [];
	const hiddenMessages: Array<{ customType: string; content: string; deliverAs?: "steer" | "followUp" | "nextTurn" }> =
		[];
	const host: GoalRuntimeHost = {
		getState: () => cloneState(state),
		setState: next => {
			state = cloneState(next);
		},
		getCurrentUsage: () => createUsage(usage),
		reviewCompletion: initial.reviewCompletion,
		stopRun: () => {
			stops.push(state?.goal);
		},
		emit: async event => {
			events.push(cloneEvent(event));
		},
		persist: (mode, persistedState) => {
			persists.push({ mode, state: cloneState(persistedState) });
		},
		sendHiddenMessage: async message => {
			hiddenMessages.push({ ...message });
		},
		now: () => now,
	};
	return {
		runtime: new GoalRuntime(host),
		stops,
		getState: () => cloneState(state),
		setState: (next: GoalModeState | undefined) => {
			state = cloneState(next);
		},
		setUsage: (next: Partial<GoalTokenUsage>) => {
			usage = createUsage(next);
		},
		advance: (ms: number) => {
			now += ms;
		},
		events,
		persists,
		hiddenMessages,
	};
}

describe("guarded goal runs", () => {
	it("restores limits and usage after a session switch without spending another iteration or charging idle time", async () => {
		const first = createHarness();
		await first.runtime.createGoal({
			objective: "Ship",
			reviewCompletion: true,
			acceptanceCommand: "  bun test  ",
			timeBudgetSeconds: 5,
			tokenBudget: 40,
			maxIterations: 3,
		});
		await first.runtime.onAgentStart();
		first.runtime.onTurnStart("model-call-1", createUsage());
		first.advance(2_100);
		first.setUsage({ input: 3, cacheWrite: 2, cacheRead: 100 });
		await first.runtime.onToolCompleted("read");
		first.runtime.onTurnStart("model-call-2", createUsage({ input: 3, cacheWrite: 2, cacheRead: 100 }));
		first.setUsage({ input: 8, cacheWrite: 2 });
		await first.runtime.onAgentEnd();
		first.runtime.clearAccounting();
		const goal = goalFromModeData({ goal: first.persists.at(-1)?.state?.goal });
		if (!goal) throw new Error("Expected durable goal");
		const reopened = createHarness({ state: { enabled: true, mode: "active", goal }, now: 500_000 });
		await reopened.runtime.onThreadResumed({ preserveActiveGoal: true });
		expect(reopened.runtime.buildContinuationPrompt()).toBeUndefined();
		expect(reopened.getState()?.goal).toMatchObject({
			status: "paused",
			iterations: 1,
			maxIterations: 3,
			timeUsedSeconds: 2,
			timeBudgetSeconds: 5,
			tokenBudget: 40,
			tokensUsed: 10,
			acceptanceCommand: "bun test",
			reviewCompletion: true,
		});
		reopened.advance(300_000);
		await reopened.runtime.resumeGoal({ reviewCompletion: false });
		await reopened.runtime.onAgentStart();
		reopened.runtime.onTurnStart("model-call-3", createUsage());
		reopened.advance(3_000);
		await reopened.runtime.onToolCompleted("read");
		await reopened.runtime.onTaskAborted({ reason: "interrupted" });
		expect(reopened.stops).toHaveLength(1);
		expect(reopened.persists.at(-1)).toMatchObject({
			mode: "goal_paused",
			state: {
				enabled: false,
				goal: {
					iterations: 2,
					status: "budget-limited",
					stopReason: "time",
					timeUsedSeconds: 5,
					reviewCompletion: true,
				},
			},
		});
		await expect(reopened.runtime.resumeGoal()).rejects.toThrow();
	});

	it("will not restore malformed limits as an unbounded goal", () => {
		const goal = createGoal({ reviewCompletion: true, iterations: 1, maxIterations: 2 });
		expect(goalFromModeData({ goal: { ...goal, maxIterations: 0 } })).toBeUndefined();
		expect(goalFromModeData({ goal: { ...goal, timeBudgetSeconds: null } })).toBeUndefined();
		expect(goalFromModeData({ goal: { ...goal, iterations: -1 } })).toBeUndefined();
		expect(goalFromModeData({ goal: { ...goal, reviewCompletion: "yes" } })).toBeUndefined();
		expect(goalFromModeData({ goal: { ...goal, acceptanceCommand: " " } })).toBeUndefined();
	});

	it("allows verified completion on the last iteration but not a replacement or a budget reset", async () => {
		let approved = false;
		const harness = createHarness({ reviewCompletion: async () => ({ approved }) });
		await harness.runtime.createGoal({ objective: "Ship", reviewCompletion: true, maxIterations: 1 });
		await harness.runtime.onAgentStart();
		harness.runtime.onTurnStart("model-call", createUsage());
		await expect(harness.runtime.replaceGoal({ objective: "Declare victory" })).rejects.toThrow();
		await expect(harness.runtime.onBudgetMutated(undefined)).rejects.toThrow();
		await expect(harness.runtime.completeGoalFromTool()).rejects.toThrow();
		expect(harness.getState()?.goal.status).toBe("active");
		approved = true;
		const completed = await harness.runtime.completeGoalFromTool("Verified all requirements");
		await harness.runtime.onAgentEnd();
		expect(completed).toMatchObject({ iterations: 1, maxIterations: 1, status: "complete" });
		expect(harness.stops).toHaveLength(0);
	});

	it("charges judge usage before committing approval and preserves exhaustion through interruption", async () => {
		const harness = createHarness({
			reviewCompletion: async () => {
				harness.setUsage({ input: 9, output: 1 });
				return { approved: true };
			},
		});
		await harness.runtime.createGoal({ objective: "Ship", tokenBudget: 10, reviewCompletion: true });
		await harness.runtime.onAgentStart();
		harness.runtime.onTurnStart("model-call", createUsage());
		await expect(harness.runtime.completeGoalFromTool()).rejects.toThrow();
		await harness.runtime.onTaskAborted({ reason: "interrupted" });
		expect(harness.getState()?.goal).toMatchObject({
			status: "budget-limited",
			stopReason: "tokens",
			tokensUsed: 10,
		});
		expect(harness.stops).toHaveLength(1);
		expect(harness.hiddenMessages).toHaveLength(0);
	});

	it("acceptance without a reviewer fails closed rather than accepting the model's claim", async () => {
		const harness = createHarness();
		await harness.runtime.createGoal({ objective: "Ship", acceptanceCommand: "bun test" });
		await expect(harness.runtime.completeGoalFromTool("passed")).rejects.toThrow();
		expect(harness.getState()?.goal).toMatchObject({ status: "paused", stopReason: "review-failed" });
	});

	it("does not let stale evidence or a review racing pause and resume complete the goal", async () => {
		const reviewing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let fresh = false;
		const harness = createHarness({
			reviewCompletion: async () => {
				if (fresh) {
					reviewing.resolve();
					await release.promise;
				}
				return { approved: true, isCurrent: () => fresh };
			},
		});
		await harness.runtime.createGoal({ objective: "Ship", reviewCompletion: true });
		await expect(harness.runtime.completeGoalFromTool()).rejects.toThrow();
		expect(harness.getState()?.goal.status).toBe("active");
		fresh = true;
		const pending = harness.runtime.completeGoalFromTool();
		await reviewing.promise;
		await harness.runtime.pauseGoal();
		await harness.runtime.resumeGoal();
		release.resolve();
		await expect(pending).rejects.toThrow();
		expect(harness.getState()?.goal.status).toBe("active");
	});
});

describe("goal runtime", () => {
	it("counts cache writes but ignores cache reads in token deltas", () => {
		expect(
			goalTokenDelta(
				createUsage({ input: 13, output: 6, cacheRead: 999, cacheWrite: 8 }),
				createUsage({ input: 10, output: 4, cacheRead: 1, cacheWrite: 5 }),
			),
		).toBe(8);
	});

	it("clamps token deltas at zero across usage resets", () => {
		expect(
			goalTokenDelta(
				createUsage({ input: 10, output: 5, cacheRead: 0, cacheWrite: 2 }),
				createUsage({ input: 100, output: 50, cacheRead: 500, cacheWrite: 20 }),
			),
		).toBe(0);
	});

	it("advances wall-clock accounting only by persisted whole seconds", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(2_500);
		harness.setUsage(createUsage({ input: 1 }));
		await harness.runtime.flushUsage("suppressed");
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(2_000);
		expect(harness.persists).toHaveLength(1);

		harness.advance(400);
		await harness.runtime.flushUsage("suppressed");
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(2_000);
		expect(harness.persists).toHaveLength(1);

		harness.advance(700);
		harness.setUsage(createUsage({ input: 2 }));
		await harness.runtime.flushUsage("suppressed");
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(3);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(3_000);
		expect(harness.persists).toHaveLength(2);
	});

	it("does not persist snapshots on wall-clock-only flushes", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(2_500);
		// Flush wall-clock time without any token usage changes.
		await harness.runtime.flushUsage("suppressed");
		// The in-memory state should still be updated.
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		// But it should not write/persist to the session log.
		expect(harness.persists).toHaveLength(0);
	});

	it("persists wall-clock-only usage before internal compaction or session-switch aborts", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(2_500);
		await harness.runtime.onTaskAborted({ reason: "internal" });

		expect(harness.getState()?.enabled).toBe(true);
		expect(harness.getState()?.goal.status).toBe("active");
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(2);
		expect(harness.persists).toHaveLength(1);
		expect(harness.persists[0]).toMatchObject({
			mode: "goal",
			state: { goal: { timeUsedSeconds: 2 } },
		});
	});

	it("resets wall-clock baseline when preserving an active goal after a no-goal switch", async () => {
		const goal = createGoal();
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.setState(undefined);
		harness.advance(10_000);
		harness.setState({ enabled: true, mode: "active", goal });

		const resumed = await harness.runtime.onThreadResumed({ preserveActiveGoal: true });
		harness.advance(1_000);
		await harness.runtime.flushUsage("suppressed");

		expect(resumed?.goal.status).toBe("active");
		expect(harness.getState()?.goal.timeUsedSeconds).toBe(1);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(11_000);
	});

	it("clears stale accounting when reconciling to a no-goal session", async () => {
		const goal = createGoal();
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.setState(undefined);
		harness.runtime.clearAccounting();
		harness.advance(10_000);
		harness.setState({ enabled: true, mode: "active", goal });

		await harness.runtime.onThreadResumed({ preserveActiveGoal: true });
		harness.advance(1_000);
		await harness.runtime.flushUsage("suppressed");

		expect(harness.getState()?.goal.timeUsedSeconds).toBe(1);
		expect(harness.runtime.snapshot.wallClock.lastAccountedAt).toBe(11_000);
	});

	it("steers only once until a budget mutation resets the cycle", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ tokenBudget: 10, tokensUsed: 8 }),
			},
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.setUsage({ input: 2 });
		await harness.runtime.flushUsage("allowed");
		expect(harness.getState()?.goal.status).toBe("budget-limited");
		expect(harness.hiddenMessages).toHaveLength(1);
		expect(harness.hiddenMessages[0]).toMatchObject({
			customType: "goal-budget-limit",
			deliverAs: "steer",
		});

		harness.setUsage({ input: 5 });
		await harness.runtime.flushUsage("allowed");
		expect(harness.hiddenMessages).toHaveLength(1);

		await harness.runtime.onBudgetMutated(20);
		expect(harness.getState()?.enabled).toBe(true);
		expect(harness.getState()?.goal.status).toBe("active");
		expect(harness.getState()?.goal.tokenBudget).toBe(20);
		expect(harness.hiddenMessages).toHaveLength(1);

		harness.setUsage({ input: 15 });
		await harness.runtime.flushUsage("allowed");
		expect(harness.getState()?.goal.status).toBe("budget-limited");
		expect(harness.hiddenMessages).toHaveLength(2);
	});

	it("pauses an active goal when an interruption aborts the task", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(1_000);
		harness.setUsage({ output: 4 });
		await harness.runtime.onTaskAborted({ reason: "interrupted" });

		const state = harness.getState();
		expect(state?.enabled).toBe(false);
		expect(state?.goal.status).toBe("paused");
		expect(state?.goal.tokensUsed).toBe(4);
		expect(state?.goal.timeUsedSeconds).toBe(1);
		expect(harness.persists.at(-1)?.mode).toBe("goal_paused");
	});

	it("auto-pauses active goals when a thread resumes", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		const resumed = await harness.runtime.onThreadResumed();
		expect(resumed?.enabled).toBe(false);
		expect(resumed?.goal.status).toBe("paused");
		expect(harness.getState()?.enabled).toBe(false);
		expect(harness.getState()?.goal.status).toBe("paused");
		expect(harness.persists.at(-1)?.mode).toBe("goal_paused");
	});

	it("preserves an active goal during internal session-switch reconciliation", async () => {
		const harness = createHarness({
			state: { enabled: true, mode: "active", goal: createGoal() },
		});

		const resumed = await harness.runtime.onThreadResumed({ preserveActiveGoal: true });

		expect(resumed?.enabled).toBe(true);
		expect(resumed?.goal.status).toBe("active");
		expect(harness.getState()?.enabled).toBe(true);
		expect(harness.getState()?.goal.status).toBe("active");
		expect(harness.persists).toHaveLength(0);
	});

	it("escapes XML in goal helpers and rendered prompts", () => {
		const objective = "Fix <root>&keep>safe";
		const goal = createGoal({ objective });
		const prompt = renderGoalPrompt("active", goal);

		expect(renderTrustedObjective(objective)).toBe("<objective>\nFix &lt;root&gt;&amp;keep&gt;safe\n</objective>");
		expect(prompt).toContain("Fix &lt;root&gt;&amp;keep&gt;safe");
		expect(prompt).not.toContain(objective);
	});

	it("escapeXmlText escapes only the XML-significant trio and leaves other characters untouched", () => {
		expect(escapeXmlText("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
		expect(escapeXmlText("'\"`")).toBe("'\"`");
	});

	it("onBudgetMutated downward to below current usage flips active to budget-limited and steers", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ tokenBudget: 100, tokensUsed: 30, status: "active" }),
			},
		});

		const next = await harness.runtime.onBudgetMutated(20);

		expect(next?.goal.status).toBe("budget-limited");
		expect(next?.goal.tokenBudget).toBe(20);
		expect(next?.goal.tokensUsed).toBe(30);
		expect(harness.hiddenMessages).toHaveLength(1);
		expect(harness.hiddenMessages[0]?.customType).toBe("goal-budget-limit");
	});

	it("dropGoal emits goal_updated with the dropped goal and clears persisted state", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ id: "g-99", objective: "Ship soon" }),
			},
		});

		const dropped = await harness.runtime.dropGoal();

		expect(dropped?.status).toBe("dropped");
		expect(dropped?.id).toBe("g-99");
		expect(harness.getState()).toBeUndefined();
		const lastEvent = harness.events.at(-1);
		if (lastEvent?.type !== "goal_updated") {
			throw new Error("expected goal_updated event after dropGoal");
		}
		expect(lastEvent.goal?.status).toBe("dropped");
		expect(lastEvent.state?.enabled).toBe(false);
	});

	it("replaces an active goal with a fresh active goal", async () => {
		const harness = createHarness({
			state: {
				enabled: true,
				mode: "active",
				goal: createGoal({ objective: "Existing", tokenBudget: 100 }),
			},
		});

		harness.runtime.onTurnStart("turn-1", createUsage());
		harness.advance(1_000);
		harness.setUsage({ input: 12 });

		const next = await harness.runtime.replaceGoal({ objective: "Second", tokenBudget: 25 });

		expect(next.enabled).toBe(true);
		expect(next.goal.objective).toBe("Second");
		expect(next.goal.status).toBe("active");
		expect(next.goal.tokenBudget).toBe(25);
		expect(next.goal.tokensUsed).toBe(0);
		expect(next.goal.timeUsedSeconds).toBe(0);
		expect(next.goal.id).not.toBe("goal-1");
		expect(harness.persists.at(-1)?.state?.goal.objective).toBe("Second");
	});
});
