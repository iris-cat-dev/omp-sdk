import { describe, expect, it } from "bun:test";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import type { GenerateContentResponse } from "@oh-my-pi/pi-ai/providers/google-types";
import type { AssistantMessageEvent, Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { captureOpenAIHttpError } from "@oh-my-pi/pi-ai/utils/openai-http";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { isRetryableError } from "@oh-my-pi/pi-utils";

const model = buildModel({
	id: "gemini-3.1-pro-preview",
	name: "Gemini 3.1 Pro",
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "",
	reasoning: true,
	input: ["text"],
	contextWindow: 1_048_576,
	maxTokens: 65_536,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});
const context: Context = { messages: [{ role: "user", content: "Use the actual context", timestamp: 1 }] };
const options = { apiKey: "test-key", providerRetryWait: async () => {} };
const html = `<!doctype html><html><head><title>Cloudflare &amp; upstream</title></head><body><script>privateDebug()</script></body></html>`;

function sse(...chunks: GenerateContentResponse[]): Response {
	return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

const good = {
	candidates: [{ content: { parts: [{ text: "Recovered" }] }, finishReason: "STOP" }],
} satisfies GenerateContentResponse;
const malformed = { candidates: [{ finishReason: "MALFORMED_RESPONSE" }] } satisfies GenerateContentResponse;

function connectionReset(): Error {
	return new Error("Transport failed", { cause: Object.assign(new Error("Peer dropped"), { code: "ECONNRESET" }) });
}

describe("Gemini transient replay", () => {
	it.each([520, 521, 522, 523, 524])(
		"retries Cloudflare HTTP %i once and reports the concise diagnostic",
		async status => {
			const bodies: unknown[] = [];
			const fetch: FetchImpl = async (_url, init) => {
				bodies.push(JSON.parse(String(init?.body)));
				return new Response(html, { status });
			};
			const result = await streamGoogle(model, context, { ...options, fetch }).result();
			expect(bodies).toHaveLength(2);
			expect(bodies[0]).toMatchObject({ contents: [{ role: "user", parts: [{ text: "Use the actual context" }] }] });
			expect(bodies[1]).toEqual(bodies[0]);
			expect(result.errorStatus).toBe(status);
			expect(result.errorMessage).toBe(`Google API error (${status}): Cloudflare & upstream`);
			expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
			expect(AIError.is(result.errorId, AIError.Flag.RetriesExhausted)).toBe(false);
		},
	);

	it.each([
		["MALFORMED_RESPONSE", () => sse(malformed)],
		[
			"code-only fetch rejection",
			() => {
				throw connectionReset();
			},
		],
		[
			"code-only body read failure",
			() =>
				new Response(new ReadableStream<Uint8Array>({ pull: controller => controller.error(connectionReset()) })),
		],
	] as const)("replays a pre-output %s without leaking discarded events", async (_case, fail) => {
		let requests = 0;
		const stream = streamGoogle(model, context, {
			...options,
			fetch: async () => (requests++ === 0 ? fail() : sse(good)),
		});
		const events: AssistantMessageEvent["type"][] = [];
		for await (const event of stream) events.push(event.type);
		const result = await stream.result();
		expect(requests).toBe(2);
		expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
		expect(result.content).toEqual([{ type: "text", text: "Recovered" }]);
	});

	it.each([
		["text", { text: "Already visible" }, "text_delta"],
		["tool", { functionCall: { id: "call", name: "read", args: {} } }, "toolcall_delta"],
	] as const)("never replays a malformed finish after emitting %s", async (_kind, part, committedEvent) => {
		let requests = 0;
		const stream = streamGoogle(model, context, {
			...options,
			fetch: async () => {
				requests++;
				return sse({ candidates: [{ content: { parts: [part] } }] }, malformed);
			},
		});
		const observed: AssistantMessageEvent["type"][] = [];
		for await (const event of stream) observed.push(event.type);
		const result = await stream.result();
		expect(requests).toBe(1);
		expect(observed.filter(type => type === committedEvent)).toHaveLength(1);
		expect(result.stopReason).toBe("error");
		expect(AIError.is(result.errorId, AIError.Flag.Transient)).toBe(true);
		expect(AIError.is(result.errorId, AIError.Flag.MalformedFunctionCall)).toBe(false);
	});

	it.each([429, 524])("returns HTTP %i without replay when throttled or explicitly vetoed", async status => {
		let requests = 0;
		const result = await streamGoogle(model, context, {
			...options,
			fetch: async () => {
				requests++;
				return new Response(status === 429 ? "Rate limit: try in 5s" : html, {
					status,
					headers: status === 524 ? { "x-should-retry": "false" } : undefined,
				});
			},
		}).result();
		expect(requests).toBe(1);
		expect(result.errorStatus).toBe(status);
	});

	it("does not replay after the initial request spends its first-event deadline", async () => {
		let requests = 0;
		const result = await streamGoogle(model, context, {
			...options,
			streamFirstEventTimeoutMs: 10,
			fetch: async (_url, init) => {
				requests++;
				const signal = init?.signal;
				if (!signal) throw new Error("Missing first-event watchdog signal");
				const { promise, reject } = Promise.withResolvers<Response>();
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				return promise;
			},
		}).result();
		expect(requests).toBe(1);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("timed out");
	});

	it("does not reissue a request when the caller aborts during backoff", async () => {
		let requests = 0;
		let waits = 0;
		const controller = new AbortController();
		const result = await streamGoogle(model, context, {
			...options,
			signal: controller.signal,
			providerRetryWait: async () => {
				waits++;
				controller.abort("Stop Gemini");
			},
			fetch: async () => {
				requests++;
				return sse(malformed);
			},
		}).result();
		expect(waits).toBe(1);
		expect(requests).toBe(1);
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Stop Gemini");
	});
});

describe("shared transient error diagnostics", () => {
	it("preserves JSON and summarizes HTML for Anthropic and OpenAI error capture", async () => {
		const page = () => new Response(html, { status: 524, headers: { "content-type": "text/html; charset=utf-8" } });
		const json = () =>
			Response.json(
				{ error: { type: "overloaded_error", code: "overloaded", message: "Overloaded" } },
				{ status: 529 },
			);
		expect((await captureOpenAIHttpError(page())).message).toBe("524 Cloudflare & upstream");
		expect((await AIError.AnthropicApiError.fromResponse(page())).message).toBe("524 Cloudflare & upstream");
		expect((await captureOpenAIHttpError(json())).code).toBe("overloaded");
		expect((await AIError.AnthropicApiError.fromResponse(json())).code).toBe("overloaded_error");
		expect(
			AIError.summarizeHtmlErrorBody(
				"<body><script>let x = '</style>'</script><p>Offline</p></body>",
				521,
				"text/html",
			),
		).toBe("Offline");
	});

	it("recognizes forwarded statuses and reset errors without overriding terminal 4xx or exhausted retries", () => {
		const reset = connectionReset();
		const terminal = new AIError.GoogleApiError("Request was rejected", 400, { cause: reset });
		expect(isRetryableError(reset)).toBe(true);
		expect(isRetryableError(new Error("Connection reset by peer"))).toBe(true);
		expect(isRetryableError(terminal)).toBe(false);
		expect(AIError.is(AIError.classify(terminal), AIError.Flag.Transient)).toBe(false);
		expect(AIError.isProviderRetryableError(terminal)).toBe(false);
		AIError.attach(reset, AIError.create(AIError.Flag.Transient, AIError.Flag.RetriesExhausted));
		expect(AIError.isProviderRetryableError(reset)).toBe(false);
		const forwarded = new Error("Google API error (523): origin unreachable");
		expect(AIError.status(forwarded)).toBe(523);
		expect(AIError.is(AIError.classify(forwarded), AIError.Flag.Transient)).toBe(true);
	});
});
