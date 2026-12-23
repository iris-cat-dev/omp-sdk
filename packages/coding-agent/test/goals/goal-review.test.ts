import { describe, expect, it } from "bun:test";
import * as os from "node:os";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { TextJudge } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { GoalReview } from "@oh-my-pi/pi-coding-agent/goals/review";
import { GoalRuntime } from "@oh-my-pi/pi-coding-agent/goals/runtime";
import type { GoalModeState } from "@oh-my-pi/pi-coding-agent/goals/state";
import { GoalTool } from "@oh-my-pi/pi-coding-agent/goals/tools/goal-tool";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import type { TodoPhase } from "@oh-my-pi/pi-tui/tools/todo";

const command = "printf goal-check";
const evidence = "The greeting was generated and the foreground check printed goal-check.";

async function harness(decide: (input: string) => string | Promise<string>, acceptanceCommand?: string) {
	let state: GoalModeState | undefined;
	let review: GoalReview | undefined;
	const todos: TodoPhase[] = [];
	const judge = new TextJudge({
		api: "test",
		provider: "test",
		model: "test-judge",
		complete: async prompt => ({ text: await decide(prompt.user) }),
	});
	const runtime = new GoalRuntime({
		getState: () => state,
		setState: next => {
			state = next;
			if (next?.goal.status !== "active") review = undefined;
			else review ??= new GoalReview("session", next.goal.id, next.goal.acceptanceCommand);
		},
		getCurrentUsage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
		emit: () => {},
		persist: () => {},
		sendHiddenMessage: async () => {},
		reviewCompletion: (goal, submission, signal) => {
			const active = review!;
			return active.review(goal, submission, {
				judge: () => judge,
				todos,
				isCurrent: () => active === review,
				hasPendingWork: () => false,
				signal,
			});
		},
	});
	const session: ToolSession = {
		cwd: os.tmpdir(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionId: () => "session",
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "bash.autoBackground.enabled": false, "bashInterceptor.enabled": false }),
		getGoalModeState: () => state,
		getGoalRuntime: () => runtime,
	};
	await runtime.createGoal({ objective: "Generate a greeting", reviewCompletion: true, acceptanceCommand });
	const tool = new GoalTool(session);
	const complete = (text = evidence, signal?: AbortSignal) =>
		tool.execute("submit", { op: "complete", evidence: text }, signal);
	function observe(toolName: string, result: AgentToolResult, args: unknown = {}) {
		review!.observe({ type: "tool_execution_start", toolCallId: "call", toolName, args }, false);
		review!.observe({ type: "tool_execution_end", toolCallId: "call", toolName, result }, false);
	}
	async function bash(input: string, sessionId = "session") {
		const context = {
			toolCall: { batchId: "batch", index: 0, total: 1, toolCalls: [{ name: "bash", id: "call" }] },
		} as AgentToolContext;
		const tool = new BashTool({ ...session, getSessionId: () => sessionId });
		const result = await tool.execute("call", { command: input }, undefined, undefined, context);
		observe("bash", result, { command: input });
		return result;
	}
	return { runtime, tool, todos, complete, observe, bash, goal: () => state?.goal };
}

describe("managed goal completion", () => {
	it("sends the original objective, current results and submission for independent review and returns the gap", async () => {
		const inputs: string[] = [];
		const h = await harness(input => {
			inputs.push(input);
			return inputs.length === 1 ? "unverified" : "complete";
		});
		h.observe("read", { content: [{ type: "text", text: "Hello, world!" }] }, { path: "greeting.txt" });
		await expect(h.complete()).rejects.toThrow(/evidence/);
		expect(h.goal()?.status).toBe("active");
		expect(inputs[0]).toContain("Generate a greeting");
		expect(inputs[0]).toContain("greeting.txt");
		expect(inputs[0]).toContain("Hello, world!");
		expect(inputs[0]).toContain(evidence);
		await h.complete("The new greeting.txt contains Hello, world! as requested.");
		expect(h.goal()?.status).toBe("complete");
	});

	it("bounds corrections including missing evidence and unresolved todos; only an operator can resume", async () => {
		let reviews = 0;
		const h = await harness(() => (++reviews === 1 ? "missing" : "complete"));
		await expect(h.complete(" ")).rejects.toThrow(/evidence/);
		h.todos.push({ name: "Finish", tasks: [{ status: "blocked", content: "Verify output" }] });
		await expect(h.complete()).rejects.toThrow(/Verify output/);
		expect(reviews).toBe(0);
		h.todos[0]!.tasks[0]!.status = "completed";
		await expect(h.complete()).rejects.toThrow(/missing/);
		expect(h.goal()).toMatchObject({ status: "paused", stopReason: "review-failed" });
		for (const op of ["resume", "drop", "create", "complete"] as const) {
			await expect(h.tool.execute("call", { op, objective: "Smaller objective", evidence })).rejects.toThrow();
		}
		expect(h.goal()).toMatchObject({ objective: "Generate a greeting", status: "paused" });
		await h.runtime.resumeGoal();
		await expect(h.complete("")).rejects.toThrow(/evidence/);
		expect(h.goal()?.status).toBe("active");
		await h.complete();
		expect(h.goal()?.status).toBe("complete");
	});

	it("pauses instead of treating judge failure as success", async () => {
		const h = await harness(() => {
			throw new Error("offline");
		});
		await expect(h.complete()).rejects.toThrow(/unavailable/);
		expect(h.goal()).toMatchObject({ status: "paused", stopReason: "review-failed" });
	});

	it.each(["resume", "edit", "abort"])("rejects an approval racing a %s during review", async action => {
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<string>();
		const h = await harness(() => {
			started.resolve();
			return response.promise;
		});
		const controller = new AbortController();
		const attempt = h.complete(evidence, controller.signal);
		await started.promise;
		if (action === "resume") {
			await h.runtime.pauseGoal();
			await h.runtime.resumeGoal();
		} else if (action === "edit") {
			h.observe("edit", { content: [{ type: "text", text: "file changed" }] });
		} else {
			controller.abort();
		}
		response.resolve("complete");
		await expect(attempt).rejects.toThrow();
		expect(h.goal()?.status).toBe("active");
	});

	it("accepts only a new exact foreground bash success after changes, not replayed details or stdout", async () => {
		let calls = 0;
		const h = await harness(() => {
			calls++;
			return "complete";
		}, command);
		const result = await h.bash(command);
		h.observe("edit", { content: [{ type: "text", text: "success" }] });
		await expect(h.complete()).rejects.toThrow(/acceptance command/);
		h.observe("bash", { ...result, details: { ...result.details, exitCode: 0 } }, { command });
		await expect(h.complete()).rejects.toThrow(/acceptance command/);
		expect(calls).toBe(0);
		await h.bash(command);
		await h.complete();
		expect(h.goal()?.status).toBe("complete");
		expect(calls).toBe(1);
	});

	it("rejects another session's result, a command with a suffix, and a failing matching command", async () => {
		const h = await harness(() => "complete", command);
		await h.bash(command, "other-session");
		await expect(h.complete()).rejects.toThrow(/acceptance command/);
		await h.bash(`${command} && true`);
		await expect(h.complete()).rejects.toThrow(/acceptance command/);
		const failure = await harness(() => "complete", "false");
		await failure.bash("false");
		await expect(failure.complete()).rejects.toThrow(/acceptance command/);
	});
});
