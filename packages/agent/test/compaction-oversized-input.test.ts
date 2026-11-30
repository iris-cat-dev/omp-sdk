import { describe, expect, test, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	DEFAULT_COMPACTION_SETTINGS,
	findReadableCompactionIndex,
	generateSummary,
	type SessionEntry,
} from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core/tokenizer";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

function createAssistantMessage(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		timestamp: Date.now(),
		provider: "mock",
		model: "mock",
		api: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
	};
}

function getModel(contextWindow: number): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return { ...model, contextWindow };
}

/** ~4 chars per cl100k token, so each turn is roughly `tokens` tokens of input. */
function turn(index: number, tokens: number): AgentMessage[] {
	return [
		{ role: "user", content: `turn ${index} ${"work ".repeat(tokens / 2)}`, timestamp: index },
		createAssistantMessage(`did ${index}`),
	];
}

function promptTextOf(call: unknown[]): string {
	const context = call[1] as { messages: { content: { type: string; text: string }[] }[] };
	return context.messages[0].content[0].text;
}

describe("summarization input budget", () => {
	test("summarizes a fitting conversation in one call", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		try {
			const summary = await generateSummary(turn(1, 200), getModel(200_000), 16_384, "test-key");
			expect(spy.mock.calls.length).toBe(1);
			expect(summary).toBe("summary");
		} finally {
			spy.mockRestore();
		}
	});

	test("preserves a whole message that fits beside a large explicit output cap", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		try {
			const text = `BEGIN HISTORY${" work".repeat(12_000)} END OF HISTORY`;
			await generateSummary(
				[{ role: "user", content: text, timestamp: 1 }],
				{ ...getModel(128_000), maxTokens: 64_000 },
				16_384,
				"test-key",
				undefined,
				undefined,
				undefined,
				{ summaryMaxTokens: 50_000 },
			);
			expect(spy.mock.calls).toHaveLength(1);
			expect(promptTextOf(spy.mock.calls[0])).toContain(text);
			expect(spy.mock.calls[0][2]?.maxTokens).toBe(50_000);
		} finally {
			spy.mockRestore();
		}
	});

	test("packs each window for the actual summary returned by the previous request", async () => {
		const text = " work".repeat(2_000);
		const size = new Tokenizer(getModel(40_000)).countTokens(text, "strict");
		const output = size * 2;
		const model = { ...getModel(Math.ceil((output + size * 2.5) / 0.8)), maxTokens: output };
		const messages: AgentMessage[] = Array.from({ length: 5 }, (_, i) => ({
			role: "user",
			content: `segment-${i}${text}`,
			timestamp: i,
		}));
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(createAssistantMessage("short"))
			.mockResolvedValueOnce(createAssistantMessage(text));
		try {
			await generateSummary(messages, model, 16_384, "key", undefined, undefined, undefined, {
				summaryMaxTokens: output,
			});
			const segments = spy.mock.calls.map(call => promptTextOf(call).match(/segment-\d/g));
			expect(segments).toEqual([["segment-0", "segment-1"], ["segment-2"], ["segment-3", "segment-4"]]);
		} finally {
			spy.mockRestore();
		}
	});

	test("folds a conversation larger than the summarizer window across calls", async () => {
		let call = 0;
		const spy = vi
			.spyOn(ai, "completeSimple")
			.mockImplementation(async () => createAssistantMessage(`summary ${++call}`));
		try {
			// The conversation plus the requested output exceeds the discounted 40k window.
			const messages = Array.from({ length: 12 }, (_, i) => turn(i, 4_000)).flat();
			const summary = await generateSummary(messages, getModel(40_000), 16_384, "test-key");

			expect(spy.mock.calls.length).toBeGreaterThan(1);
			expect(summary).toBe(`summary ${spy.mock.calls.length}`);

			// Every window is inside the budget, and every window after the first
			// carries the summary of the ones before it.
			const prompts = spy.mock.calls.map(promptTextOf);
			for (const prompt of prompts) {
				expect(prompt.length).toBeLessThan(40_000 * 4);
			}
			expect(prompts[0]).not.toContain("<previous-summary>");
			expect(prompts[1]).toContain("<previous-summary>\nsummary 1\n</previous-summary>");

			// The fold covers the whole span: first and last turns both reach a call.
			expect(prompts[0]).toContain("turn 0");
			expect(prompts[prompts.length - 1]).toContain("turn 11");
		} finally {
			spy.mockRestore();
		}
	});

	test("shrinks windows when the provider rejects a prompt the catalog said would fit", async () => {
		// claude-sonnet-4-5 advertises a 1M window but is beta-gated to 200k on
		// OAuth credentials (`anthropic.ts` never advertises the 1M beta), so the
		// only authority on the real cap is the rejection itself.
		const providerCapChars = 160_000;
		const rejected: number[] = [];
		let call = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const prompt = promptTextOf([_model, context]);
			if (prompt.length > providerCapChars) {
				rejected.push(prompt.length);
				throw new Error(`400 prompt is too long: ${prompt.length} tokens > ${providerCapChars} maximum`);
			}
			return createAssistantMessage(`summary ${++call}`);
		});
		try {
			const messages = Array.from({ length: 60 }, (_, i) => turn(i, 4_000)).flat();
			const summary = await generateSummary(messages, getModel(400_000), 16_384, "test-key");

			// The first plan trusted the catalog and was rejected; the fold halved
			// the window instead of failing the compaction.
			expect(rejected.length).toBeGreaterThan(0);
			expect(rejected.length).toBeLessThan(4);
			expect(summary).toBe(`summary ${call}`);
			const accepted = spy.mock.calls.map(promptTextOf).filter(p => p.length <= providerCapChars);
			expect(accepted[0]).toContain("turn 0");
			expect(accepted[accepted.length - 1]).toContain("turn 59");
		} finally {
			spy.mockRestore();
		}
	});

	test("keeps the window floor inside a small model's context", async () => {
		// Recovery must be able to shrink to a model-relative floor.
		const providerCapChars = 26_000;
		const accepted: string[] = [];
		let rejected = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async (_model, context) => {
			const prompt = promptTextOf([_model, context]);
			if (prompt.length > providerCapChars) {
				rejected++;
				throw new Error(`400 prompt is too long: ${prompt.length} tokens > ${providerCapChars} maximum`);
			}
			accepted.push(prompt);
			return createAssistantMessage("summary");
		});
		try {
			const messages = Array.from({ length: 12 }, (_, i) => turn(i, 4_000)).flat();
			const summary = await generateSummary(messages, getModel(40_000), 16_384, "test-key");
			expect(summary).toBe("summary");
			expect(rejected).toBeGreaterThan(0);
			expect(accepted.length).toBeGreaterThan(1);
			expect(accepted[0]).toContain("turn 0");
			expect(accepted.at(-1)).toContain("turn 11");
		} finally {
			spy.mockRestore();
		}
	});

	test("reserves space for an oversized message and a carried summary on a tiny model", async () => {
		const window = 8_192;
		const model = { ...getModel(window), maxTokens: window };
		const tokenizer = new Tokenizer(model);
		const carried = " history".repeat(3_000);
		const text = `BEGIN ${"🧪".repeat(3_000)} END`;
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("summary"));
		try {
			await generateSummary(
				[{ role: "user", content: text, timestamp: 1 }],
				model,
				16_384,
				"test-key",
				undefined,
				undefined,
				carried,
			);
			expect(spy.mock.calls).toHaveLength(1);
			const [requestedModel, context, options] = spy.mock.calls[0];
			const prompt = promptTextOf([requestedModel, context]);
			expect(prompt).toContain(carried);
			expect(prompt).toContain("BEGIN");
			expect(prompt).toContain("more characters truncated");
			expect(tokenizer.countTokens(prompt, "strict") + (options?.maxTokens ?? 0)).toBeLessThan(window);
		} finally {
			spy.mockRestore();
		}
	});

	test("does not discard a message when the carried summary exhausts the input budget", async () => {
		const completeImpl = vi.fn(async () => createAssistantMessage("summary"));
		const error = await generateSummary(
			[{ role: "user", content: "New progress", timestamp: 1 }],
			getModel(4_096),
			16_384,
			"test-key",
			undefined,
			undefined,
			" history".repeat(4_000),
			{ completeImpl },
		).catch((caught: unknown) => caught);
		expect(AIError.is(AIError.classify(error), AIError.Flag.ContextOverflow)).toBe(true);
		expect(completeImpl).not.toHaveBeenCalled();
	});

	test("propagates a non-overflow failure instead of shrinking", async () => {
		let calls = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			calls++;
			throw new Error("provider exploded");
		});
		try {
			const messages = Array.from({ length: 12 }, (_, i) => turn(i, 4_000)).flat();
			await expect(generateSummary(messages, getModel(40_000), 16_384, "test-key")).rejects.toThrow(
				"provider exploded",
			);
			expect(calls).toBe(1);
		} finally {
			spy.mockRestore();
		}
	});

	test("carries a caller-supplied previous summary into the first window", async () => {
		const spy = vi.spyOn(ai, "completeSimple").mockResolvedValue(createAssistantMessage("merged"));
		try {
			await generateSummary(turn(1, 200), getModel(200_000), 16_384, "test-key", undefined, undefined, "earlier");
			expect(promptTextOf(spy.mock.calls[0])).toContain("<previous-summary>\nearlier\n</previous-summary>");
		} finally {
			spy.mockRestore();
		}
	});
});

function compactionEntry(id: string, preserveData?: Record<string, unknown>): SessionEntry {
	return {
		type: "compaction",
		id,
		parentId: null,
		timestamp: new Date().toISOString(),
		summary: "summary",
		firstKeptEntryId: `${id}-kept`,
		tokensBefore: 1,
		preserveData,
	} satisfies SessionEntry;
}

describe("readable compaction boundary", () => {
	const local = compactionEntry("local");
	const remote = compactionEntry("remote", {
		openaiRemoteCompaction: { provider: "openai-codex", replacementHistory: [] },
	});
	const entries = [local, remote];

	test("skips a provider-native compaction another provider cannot replay", () => {
		const model = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS, model)).toBe(0);
	});

	test("keeps a provider-native compaction the same provider can replay", () => {
		const model = getBundledModel("openai-codex", "gpt-5.6-sol");
		if (!model) throw new Error("Expected built-in openai-codex/gpt-5.6-sol to exist");
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS, model)).toBe(1);
	});

	test("without an active model the newest entry is the boundary", () => {
		expect(findReadableCompactionIndex(entries, DEFAULT_COMPACTION_SETTINGS)).toBe(1);
	});
});
