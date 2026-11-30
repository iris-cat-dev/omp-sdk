import { afterEach, describe, expect, test, vi } from "bun:test";
import { setImmediate as afterQueuedJobs } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	compact,
	createFileOps,
	DEFAULT_COMPACTION_SETTINGS,
	generateHandoff,
	generateSummary,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

// Pins the fix for the "raw 401 surfaced as Compaction failed:" bug.
//
// When a real provider returns HTTP 401/403 from a summarization call,
// `instrumentedCompleteSimple` resolves with `stopReason: "error"` and
// `errorStatus` populated by the provider's catch block (e.g.
// `packages/ai/src/providers/anthropic.ts`). The compaction layer must
// surface that status on the thrown Error so
// `AgentSession.#isCompactionAuthFailure` can route to the authenticated
// fallback model instead of dumping the raw `<status> <body>` string
// into the UI.
//
// `generateHandoff` is the cheapest vehicle (one LLM call). The same
// `createSummarizationError` helper backs every summarizer throw site
// in `packages/agent/src/compaction/compaction.ts`, so verifying one
// site is sufficient to lock the contract.

function makeAssistantStop(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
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

function makeAssistantError(errorStatus: number | undefined, errorMessage: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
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
		stopReason: "error",
		errorMessage,
		...(errorStatus !== undefined ? { errorStatus } : {}),
	};
}

function getAnthropicModel(): Model {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("Expected built-in anthropic/claude-sonnet-4-5 to exist");
	return model;
}

const handoffMessages: AgentMessage[] = [
	{ role: "user", content: "begin", timestamp: 1 },
	makeAssistantStop([{ type: "text", text: "ok" }]),
];

function makeUserMessage(text: string, timestamp = Date.now()): AgentMessage {
	return { role: "user", content: text, timestamp };
}

const HISTORY_TEXT = "history msg";
const TURN_PREFIX_TEXT = "turn prefix msg";

function makePreparation(overrides: Partial<CompactionPreparation> = {}): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [
			makeUserMessage(HISTORY_TEXT),
			makeAssistantStop([{ type: "text", text: "history reply" }]),
		],
		turnPrefixMessages: [makeUserMessage(TURN_PREFIX_TEXT)],
		recentMessages: [makeUserMessage("recent msg")],
		isSplitTurn: true,
		tokensBefore: 12_345,
		fileOps: createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false },
		...overrides,
	};
}

function abortedReply(): AssistantMessage {
	return {
		...makeAssistantStop([{ type: "text", text: "Partial summ" }]),
		stopReason: "aborted",
	};
}

type SummaryRequest = "history" | "prefix" | "short";

function summaryRequestOf(context: Context): SummaryRequest {
	const messages = JSON.stringify(context.messages);
	if (messages.includes(TURN_PREFIX_TEXT)) return "prefix";
	if (messages.includes(HISTORY_TEXT)) return "history";
	return "short";
}

const oversizedHistory: AgentMessage[] = Array.from({ length: 6 }, (_, i) =>
	makeUserMessage(`${HISTORY_TEXT} ${i} ${"work ".repeat(1_500)}`),
);
const smallSummarizer = { ...getAnthropicModel(), contextWindow: 8_192, maxTokens: 2_000 };

afterEach(() => {
	vi.restoreAllMocks();
});

describe("compaction error-status propagation", () => {
	test("generateHandoff throws Error with .status === 401 when provider returns 401", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(
				401,
				'401 {"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
			),
		);

		const error = await generateHandoff(handoffMessages, getAnthropicModel(), "stale-key", {
			systemPrompt: ["sp"],
			tools: [],
		}).catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		expect(e.status).toBe(401);
		// Message still carries the upstream body so logs and telemetry
		// retain the raw provider envelope.
		expect(e.message).toContain("Handoff generation failed");
		expect(e.message).toContain("authentication_error");
	});

	test("compact() fan-out throws Error with .status === 403 when provider returns 403", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(403, '403 {"error":{"type":"forbidden","message":"Access denied"}}'),
		);

		const error = await compact(makePreparation(), getAnthropicModel(), "stale-key").catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		expect(e.status).toBe(403);
		expect(e.message).toMatch(/Summarization failed|Turn prefix summarization failed/);
	});

	test("missing errorStatus does not attach .status (preserves auth_unavailable regex path)", async () => {
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			makeAssistantError(undefined, "503 auth_unavailable: no auth available (providers=codex, model=gpt-5.4-mini)"),
		);

		const error = await generateHandoff(handoffMessages, getAnthropicModel(), "stale-key", {
			systemPrompt: ["sp"],
			tools: [],
		}).catch(err => err);

		expect(error).toBeInstanceOf(Error);
		const e = error as Error & { status?: number };
		// Synthetic pi-native gateway errors don't carry HTTP status; the
		// upstream regex on `auth_unavailable` is the load-bearing detector.
		expect(e.status).toBeUndefined();
		expect(e.message).toContain("auth_unavailable");
	});
});

describe("compaction cancellation", () => {
	test.each(["history", "prefix"] as const)(
		"first %s failure cancels the other request and awaits its cleanup",
		async failing => {
			const failure = new Error(`${failing} summary failed`);
			const fail = Promise.withResolvers<void>();
			const cleanup = Promise.withResolvers<void>();
			const aborted = vi.fn();
			const completeImpl = vi.fn(async (_model: Model, context: Context, options: SimpleStreamOptions) => {
				if (summaryRequestOf(context) === failing) {
					await fail.promise;
					throw failure;
				}
				const signal = options.signal;
				signal?.addEventListener("abort", () => aborted(signal.reason), { once: true });
				await cleanup.promise;
				return abortedReply();
			});
			let settled = false;
			const result = compact(
				makePreparation({ messagesToSummarize: oversizedHistory }),
				smallSummarizer,
				"key",
				undefined,
				undefined,
				{ completeImpl, oneshotRetry: false },
			)
				.catch((error: unknown) => error)
				.finally(() => {
					settled = true;
				});

			try {
				await afterQueuedJobs();
				expect(completeImpl).toHaveBeenCalledTimes(2);
				const history = completeImpl.mock.calls.find(call => summaryRequestOf(call[1]) === "history");
				expect(history).toBeDefined();
				expect(JSON.stringify(history?.[1].messages)).not.toContain(`${HISTORY_TEXT} 5 `);

				fail.resolve();
				await afterQueuedJobs();
				expect(aborted).toHaveBeenCalledTimes(1);
				expect(aborted).toHaveBeenCalledWith(failure);
				expect(settled).toBe(false);

				cleanup.resolve();
				expect(await result).toBe(failure);
				expect(completeImpl).toHaveBeenCalledTimes(2);
			} finally {
				fail.resolve();
				cleanup.resolve();
				await result;
			}
		},
	);

	test("forwards the caller's reason to both in-flight summaries", async () => {
		const controller = new AbortController();
		const reason = new Error("caller cancelled compaction");
		const release = Promise.withResolvers<void>();
		const signals: Partial<Record<SummaryRequest, AbortSignal | undefined>> = {};
		const completeImpl = vi.fn(async (_model: Model, context: Context, options: SimpleStreamOptions) => {
			signals[summaryRequestOf(context)] = options.signal;
			await release.promise;
			return abortedReply();
		});
		const result = compact(makePreparation(), getAnthropicModel(), "key", undefined, controller.signal, {
			completeImpl,
			oneshotRetry: false,
		}).catch((error: unknown) => error);

		try {
			await afterQueuedJobs();
			expect(completeImpl).toHaveBeenCalledTimes(2);
			controller.abort(reason);
			expect(signals.history?.reason).toBe(reason);
			expect(signals.prefix?.reason).toBe(reason);

			release.resolve();
			const error = await result;
			expect(error).toBeInstanceOf(AIError.AbortError);
			expect((error as Error).cause).toBe(reason);
			expect(completeImpl).toHaveBeenCalledTimes(2);
		} finally {
			release.resolve();
			await result;
		}
	});

	test.each(["before request", "during request", "from provider"] as const)(
		"ends the history fold when cancellation occurs %s",
		async when => {
			const controller = new AbortController();
			const reason = new Error("caller cancelled compaction");
			if (when === "before request") controller.abort(reason);
			const completeImpl = vi.fn(async () => {
				if (when === "from provider") return abortedReply();
				controller.abort(reason);
				return makeAssistantStop([{ type: "text", text: "Partial summ" }]);
			});
			const error = await generateSummary(
				oversizedHistory,
				smallSummarizer,
				16_384,
				"key",
				controller.signal,
				undefined,
				undefined,
				{ completeImpl, oneshotRetry: false },
			).catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(AIError.AbortError);
			expect((error as Error).cause).toBe(when === "from provider" ? undefined : reason);
			expect(completeImpl).toHaveBeenCalledTimes(when === "before request" ? 0 : 1);
		},
	);
});
