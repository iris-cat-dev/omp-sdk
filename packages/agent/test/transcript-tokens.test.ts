import { describe, expect, test } from "bun:test";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import {
	estimateTranscriptTokens,
	findTranscriptUsageAnchor,
	isTranscriptUsageAnchor,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core/types";
import type { AssistantMessage, ToolCall, ToolResultMessage, Usage } from "@oh-my-pi/pi-ai";
import { kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";

const tokenizer = new Tokenizer();

function usage(overrides: Partial<Usage> = {}): Usage {
	return {
		input: 1_000,
		output: 200,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 1_200,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...overrides,
	};
}

function assistant(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "mock",
		provider: "mock",
		model: "mock-model",
		usage: usage(),
		stopReason: "stop",
		timestamp: Date.now(),
		...overrides,
	};
}

function user(text: string): AgentMessage {
	return { role: "user", content: text, timestamp: Date.now() };
}

// Contract: transcript sizing charges the provider's own report for the prefix
// it already measured and tokenizes only the tail appended after it. Getting
// this wrong either re-tokenizes the whole history every turn (the cost this
// exists to avoid) or double-counts the anchored prefix into a false
// compaction trigger.
describe("findTranscriptUsageAnchor", () => {
	test("anchors on the newest settled assistant with usable usage", () => {
		const older = assistant("older");
		const newer = assistant("newer");
		const anchor = findTranscriptUsageAnchor([user("a"), older, user("b"), newer, user("c")]);
		expect(anchor?.message).toBe(newer);
		expect(anchor?.index).toBe(3);
		expect(anchor?.tokens).toBeGreaterThan(0);
	});

	test("skips aborted and errored turns and falls back to an older usable one", () => {
		const good = assistant("good");
		const messages = [
			good,
			assistant("aborted", { stopReason: "aborted" }),
			assistant("errored", { stopReason: "error" }),
		];
		expect(findTranscriptUsageAnchor(messages)?.message).toBe(good);
	});

	test("rejects usage carrying no usable context numbers", () => {
		const empty = assistant("empty", {
			usage: usage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }),
		});
		expect(isTranscriptUsageAnchor(empty)).toBe(false);
		expect(findTranscriptUsageAnchor([empty])).toBeUndefined();
	});

	test("fromIndex hides stale pre-compaction usage from the scan", () => {
		const stale = assistant("summarized away");
		const messages = [stale, user("kept")];
		expect(findTranscriptUsageAnchor(messages)?.message).toBe(stale);
		expect(findTranscriptUsageAnchor(messages, 1)).toBeUndefined();
	});

	test("non-assistant roles never anchor", () => {
		expect(isTranscriptUsageAnchor(user("hi"))).toBe(false);
	});
});

describe("estimateTranscriptTokens", () => {
	test("charges provider usage for the prefix and tokenizes only the tail", () => {
		const anchorMessage = assistant("anchored turn");
		const tail = user("x".repeat(4_000));
		const anchored = estimateTranscriptTokens([user("ancient"), anchorMessage, tail], tokenizer);

		// Provider report for the prefix, plus a local count of the tail only —
		// the pre-anchor "ancient" message is already inside the report.
		const anchorTokens = findTranscriptUsageAnchor([anchorMessage])?.tokens ?? 0;
		expect(anchored).toBeGreaterThan(anchorTokens);
		expect(anchored).toBe(anchorTokens + tokenizer.countMessages([tail]));
	});

	test("the local floor ignores provider usage so it cannot be deflated", () => {
		const messages = [user("a".repeat(400)), assistant("reply"), user("b".repeat(400))];
		const anchored = estimateTranscriptTokens(messages, tokenizer);
		const local = tokenizer.countMessages(messages);
		// The anchored arm inherits the provider's 1.2k-token report; the local
		// floor counts only message bytes, so the two must not coincide.
		expect(anchored).not.toBe(local);
		expect(local).toBeLessThan(anchored);
	});

	test("unanchored transcripts fall back to counting every message from countFromIndex", () => {
		const messages = [user("a".repeat(400)), user("b".repeat(400))];
		const all = estimateTranscriptTokens(messages, tokenizer);
		const skipFirst = estimateTranscriptTokens(messages, tokenizer, { countFromIndex: 1 });
		expect(all).toBeGreaterThan(skipFirst);
		expect(skipFirst).toBeGreaterThan(0);
	});

	test("a hidden anchor still counts the whole transcript locally", () => {
		// anchorFromIndex gates only the anchor scan; content accounting stays
		// governed by countFromIndex so a stale-usage guard cannot silently drop
		// real messages from the estimate.
		const messages = [assistant("stale usage"), user("y".repeat(400))];
		const hidden = estimateTranscriptTokens(messages, tokenizer, { anchorFromIndex: messages.length });
		expect(hidden).toBe(tokenizer.countMessages(messages));
	});
});

describe("Cursor transcript usage tails", () => {
	const contextTokens = 183_384;
	const completedAt = 4_000;
	const execCall = { type: "toolCall", id: "exec", name: "bash", arguments: {} } satisfies ToolCall;
	const clientCall = { ...execCall, id: "client" };

	function turn(overrides: Partial<AssistantMessage> = {}): AssistantMessage {
		return assistant("done", {
			api: "cursor-agent",
			provider: "cursor",
			timestamp: 1_000,
			completedAt,
			usage: usage({ contextTokens }),
			content: [execCall, clientCall, { type: "text", text: "done" }],
			...overrides,
		});
	}

	function result(toolCallId: string, timestamp: number): ToolResultMessage {
		return {
			role: "toolResult",
			toolCallId,
			toolName: "bash",
			content: [{ type: "text", text: "result ".repeat(2_000) }],
			isError: false,
			timestamp,
		};
	}

	test("rebuilt Cursor usage includes in-turn results but not client results or subsequent messages", () => {
		const secondExecCall = { ...execCall, id: "exec-2" };
		const anchor = turn({ content: [execCall, secondExecCall, clientCall] });
		const tail = [result(clientCall.id, completedAt + 1), user("follow-up")];
		const messages = [
			user("go"),
			anchor,
			result(execCall.id, 2_000),
			result(secondExecCall.id, completedAt),
			...tail,
		];
		expect(estimateTranscriptTokens(messages, tokenizer)).toBe(contextTokens + tokenizer.countMessages(tail));
	});

	test("live Cursor uses the exec-resolved marker when no completion timestamp exists", () => {
		const resolvedCall = { ...execCall, [kCursorExecResolved]: true as const };
		const anchor = turn({ completedAt: undefined, content: [resolvedCall, clientCall] });
		const ordinary = result(clientCall.id, 5_001);
		const messages = [anchor, result(resolvedCall.id, 5_000), ordinary];
		expect(estimateTranscriptTokens(messages, tokenizer)).toBe(contextTokens + tokenizer.countMessage(ordinary));
	});

	test("an unrelated result or intervening message ends the covered prefix", () => {
		const covered = result(execCall.id, 2_000);
		const displaced = result(clientCall.id, 3_000);
		for (const boundary of [result("unrelated", 2_500), user("follow-up")]) {
			const tail = [boundary, displaced];
			expect(estimateTranscriptTokens([turn(), covered, ...tail], tokenizer)).toBe(
				contextTokens + tokenizer.countMessages(tail),
			);
		}
	});

	test("other providers still count results immediately after the usage anchor", () => {
		const anchor = turn({ api: "mock", provider: "mock" });
		const ordinary = result(execCall.id, 2_000);
		expect(estimateTranscriptTokens([anchor, ordinary], tokenizer)).toBe(
			contextTokens + tokenizer.countMessage(ordinary),
		);
	});
});
