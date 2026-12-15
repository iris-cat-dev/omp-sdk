import { describe, expect, it } from "bun:test";
import { streamGoogle } from "@oh-my-pi/pi-ai/providers/google";
import { streamGoogleVertex } from "@oh-my-pi/pi-ai/providers/google-vertex";
import type { GenerateContentParameters, GenerateContentResponse } from "@oh-my-pi/pi-ai/providers/google-types";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { withEnv } from "./helpers";

const context: Context = {
	systemPrompt: ["Answer precisely."],
	messages: [{ role: "user", content: "Explain the result.", timestamp: 1 }],
};
const officialBase = "https://generativelanguage.googleapis.com/v1beta";
const cap = 262_144;
const metadata = {
	reasoning: true,
	input: ["text" as const],
	contextWindow: 1_048_576,
	cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 },
};
const hydrogen = buildModel({
	...metadata,
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "google-generative-ai",
	provider: "google",
	baseUrl: officialBase,
	maxTokens: 65_536,
});
const vertexHydrogen = buildModel({
	...metadata,
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "",
	maxTokens: 65_536,
});
const vertexPrevious = buildModel({
	...metadata,
	id: "gemini-3.1-pro-preview",
	name: "Gemini 3.1 Pro",
	api: "google-vertex",
	provider: "google-vertex",
	baseUrl: "",
	maxTokens: 65_536,
});
const clearVertexEnv = {
	GOOGLE_CLOUD_PROJECT: undefined,
	GCP_PROJECT: undefined,
	GCLOUD_PROJECT: undefined,
	GOOGLE_VERTEX_LOCATION: undefined,
	GOOGLE_CLOUD_LOCATION: undefined,
	VERTEX_LOCATION: undefined,
};

interface RecordedPost {
	url: string;
	body: Record<string, unknown>;
	headers: Headers;
	signal: AbortSignal | null | undefined;
	timeout: unknown;
}

function recordPosts(respond: (post: RecordedPost, index: number) => Response | Promise<Response>) {
	const posts: RecordedPost[] = [];
	const fetch: FetchImpl = async (input, init) => {
		const post: RecordedPost = {
			url: input instanceof Request ? input.url : String(input),
			body: JSON.parse(String(init?.body)),
			headers: new Headers(init?.headers),
			signal: init?.signal,
			timeout: init && "timeout" in init ? init.timeout : undefined,
		};
		posts.push(post);
		return respond(post, posts.length - 1);
	};
	return { fetch, posts };
}

function sse(...chunks: GenerateContentResponse[]): Response {
	return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
		headers: { "Content-Type": "text/event-stream" },
	});
}

const firstSegment: GenerateContentResponse = {
	candidates: [{ content: { parts: [{ text: "First " }] }, finishReason: "CONTINUATION", continuationToken: "t1" }],
};

const end: GenerateContentResponse = {
	candidates: [{ content: { parts: [{ text: "last" }] }, finishReason: "STOP" }],
};

const vertexModelPath = (id: string) => `publishers/google/models/${id}:streamGenerateContent?alt=sse`;

describe("Gemini GenerateContent segmented responses", () => {
	it("sends Neon xhigh and continues past the limit reported by model discovery", async () => {
		const neon = buildModel({
			...metadata,
			id: "gemini-4-neon",
			name: "Gemini 4 Neon",
			api: "google-generative-ai",
			provider: "google",
			baseUrl: officialBase,
			reasoning: false,
			maxTokens: 65_536,
		});
		const { fetch, posts } = recordPosts((_post, index) => sse(index === 0 ? firstSegment : end));
		const result = await streamSimple(neon, context, {
			apiKey: "test-key",
			reasoning: Effort.XHigh,
			maxTokens: cap,
			fetch,
		}).result();

		const body = {
			contents: [{ role: "user", parts: [{ text: "Explain the result." }] }],
			systemInstruction: { parts: [{ text: "Answer precisely." }] },
			generationConfig: {
				maxOutputTokens: cap,
				thinkingConfig: { includeThoughts: true, thinkingLevel: "xhigh" },
			},
		};
		expect(posts.map(post => post.body)).toEqual([body, { ...body, continuationToken: "t1" }]);
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "First last" }] });
	});

	it("resends the formatted body with successive tokens and delivers one billed reply with the latest context size", async () => {
		const { fetch, posts } = recordPosts((_post, index) => {
			switch (index) {
				case 0:
					return sse(firstSegment, {
						usageMetadata: {
							promptTokenCount: 10,
							candidatesTokenCount: 20,
							thoughtsTokenCount: 5,
							totalTokenCount: 35,
						},
					});
				case 1:
					return sse({
						candidates: [
							{
								content: { parts: [{ text: "second " }] },
								finishReason: "CONTINUATION",
								continuationToken: "t2",
							},
						],
						usageMetadata: {
							promptTokenCount: 35,
							candidatesTokenCount: 15,
							totalTokenCount: 50,
							cachedContentTokenCount: 5,
						},
					});
				case 2:
					return sse(end, {
						usageMetadata: {
							promptTokenCount: 50,
							candidatesTokenCount: 7,
							totalTokenCount: 57,
							cachedContentTokenCount: 10,
						},
					});
				default:
					throw new Error("Unexpected request after the final segment");
			}
		});
		const stream = streamGoogle(hydrogen, context, {
			apiKey: "test-key",
			maxTokens: hydrogen.maxTokens ?? undefined,
			fetch,
			onPayload(params) {
				const request = params as GenerateContentParameters;
				return { ...request, config: { ...request.config, temperature: 0.4 } };
			},
		});
		const events: string[] = [];
		for await (const event of stream) events.push(event.type);
		const result = await stream.result();

		const expectedBody = {
			contents: [{ role: "user", parts: [{ text: "Explain the result." }] }],
			systemInstruction: { parts: [{ text: "Answer precisely." }] },
			generationConfig: { maxOutputTokens: cap, temperature: 0.4 },
		};
		expect(posts.map(post => post.body)).toEqual([
			expectedBody,
			{ ...expectedBody, continuationToken: "t1" },
			{ ...expectedBody, continuationToken: "t2" },
		]);
		expect(events).toEqual(["start", "text_start", "text_delta", "text_delta", "text_delta", "text_end", "done"]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "First second last" }]);
		expect(result.usage).toMatchObject({
			input: 80,
			output: 47,
			reasoningTokens: 5,
			cacheRead: 15,
			totalTokens: 142,
			contextTokens: 57,
		});
	});

	it("retries only the same resume POST on throttling and missing headers, without replaying streamed text", async () => {
		const { fetch, posts } = recordPosts((post, index) => {
			if (index === 0) return sse(firstSegment);
			if (index === 1) return new Response("throttled", { status: 429, headers: { "Retry-After": "0" } });
			if (index === 2) {
				const { promise, reject } = Promise.withResolvers<Response>();
				post.signal?.addEventListener("abort", () => reject(post.signal?.reason), { once: true });
				return promise;
			}
			return sse(end);
		});
		const result = await streamGoogle(hydrogen, context, {
			apiKey: "test-key",
			maxTokens: cap,
			maxRetryDelayMs: 1,
			streamFirstEventTimeoutMs: 20,
			fetch,
		}).result();

		expect(posts.map(post => post.body.continuationToken)).toEqual([undefined, "t1", "t1", "t1"]);
		expect(posts.slice(1).map(post => post.body)).toEqual([
			{ ...posts[0]?.body, continuationToken: "t1" },
			{ ...posts[0]?.body, continuationToken: "t1" },
			{ ...posts[0]?.body, continuationToken: "t1" },
		]);
		expect(posts.map(post => post.timeout)).toEqual([false, false, false, false]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "First last" }]);
	});

	it.each([false, true])("never restarts generation after a failed resume (retry veto: %s)", async veto => {
		const { fetch, posts } = recordPosts((_post, index) => {
			if (index === 0) return sse({ candidates: [{ finishReason: "CONTINUATION", continuationToken: "t1" }] });
			const headers = { "Retry-After": "0", ...(veto ? { "x-should-retry": "false" } : undefined) };
			return new Response("Origin timed out", { status: 524, headers });
		});
		const result = await streamGoogle(hydrogen, context, {
			apiKey: "test-key",
			maxTokens: cap,
			maxRetryDelayMs: 1,
			providerRetryWait: async () => {},
			fetch,
		}).result();

		expect(posts.map(post => post.body.continuationToken)).toEqual(
			veto ? [undefined, "t1"] : [undefined, "t1", "t1", "t1", "t1"],
		);
		expect(result.errorStatus).toBe(524);
	});

	it("reports length at the requested cap and sizes context from the latest segment when Google omits the total", async () => {
		const { fetch } = recordPosts((_post, index) =>
			index === 0
				? sse(firstSegment, {
						usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 20, totalTokenCount: 30 },
					})
				: sse({
						candidates: [{ content: { parts: [{ text: "last" }] }, finishReason: "MAX_TOKENS" }],
						usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 7, thoughtsTokenCount: 3 },
					}),
		);
		const result = await streamGoogle(hydrogen, context, { apiKey: "test-key", maxTokens: cap, fetch }).result();

		expect(result.stopReason).toBe("length");
		expect(result.content).toEqual([{ type: "text", text: "First last" }]);
		expect(result.usage.contextTokens).toBe(40);
	});

	it("preserves a truncated result if the supported route ends a segment without a token", async () => {
		const { fetch, posts } = recordPosts(() =>
			sse({ candidates: [{ content: { parts: [{ text: "First " }] }, finishReason: "CONTINUATION" }] }),
		);
		const result = await streamGoogle(hydrogen, context, { apiKey: "test-key", maxTokens: cap, fetch }).result();

		expect(posts).toHaveLength(1);
		expect(result.stopReason).toBe("length");
		expect(result.content).toEqual([{ type: "text", text: "First " }]);
	});

	it("does not treat a large output budget alone as permission to resend a token", async () => {
		const { fetch, posts } = recordPosts((_post, index) => sse(index === 0 ? firstSegment : end));
		const otherModel = {
			...hydrogen,
			id: "gemini-4-zen",
			compat: { ...hydrogen.compat, supportsGoogleContinuation: false },
		};
		await streamGoogle(otherModel, context, { apiKey: "test-key", maxTokens: cap, fetch }).result();

		expect(posts).toHaveLength(1);
		expect(posts[0]?.body.generationConfig).toEqual({ maxOutputTokens: cap });
	});

	it("caps a catalog-enabled model at one segment when its base URL points at a gateway", async () => {
		const { fetch, posts } = recordPosts((_post, index) => sse(index === 0 ? firstSegment : end));
		await streamGoogle({ ...hydrogen, baseUrl: "https://gateway.example/v1beta" }, context, {
			apiKey: "test-key",
			maxTokens: cap,
			fetch,
		}).result();

		expect(posts).toHaveLength(1);
		expect(posts[0]?.body.generationConfig).toEqual({ maxOutputTokens: 65_536 });
	});
});

describe("Vertex API-key routing", () => {
	it("uses the explicit project over the environment and never falls back from an explicit region", async () => {
		await withEnv({ ...clearVertexEnv, GOOGLE_CLOUD_PROJECT: "ambient-project" }, async () => {
			const { fetch, posts } = recordPosts(() => new Response("model unavailable", { status: 404 }));
			const result = await streamGoogleVertex(vertexPrevious, context, {
				apiKey: "test-key",
				project: "explicit-project",
				location: "eu",
				fetch,
			}).result();

			expect(posts.map(post => post.url)).toEqual([
				`https://aiplatform.eu.rep.googleapis.com/v1/projects/explicit-project/locations/eu/${vertexModelPath(vertexPrevious.id)}`,
			]);
			expect(posts[0]?.headers.get("x-goog-api-key")).toBe("test-key");
			expect(result.errorStatus).toBe(404);
		});
	});

	it("keeps express routing and a single-segment cap when no project is configured", async () => {
		await withEnv(clearVertexEnv, async () => {
			const { fetch, posts } = recordPosts((_post, index) => sse(index === 0 ? firstSegment : end));
			await streamGoogleVertex(vertexHydrogen, context, { apiKey: "test-key", maxTokens: cap, fetch }).result();

			expect(posts.map(post => post.url)).toEqual([
				`https://aiplatform.googleapis.com/v1/${vertexModelPath(vertexHydrogen.id)}`,
			]);
			expect(posts[0]?.body.generationConfig).toEqual({ maxOutputTokens: 65_536 });
		});
	});

	it("replays past a regional veto and resumes on the global endpoint that accepted the first segment", async () => {
		await withEnv(
			{ ...clearVertexEnv, GCP_PROJECT: "env-project", GOOGLE_VERTEX_LOCATION: "europe-west4" },
			async () => {
				const { fetch, posts } = recordPosts((post, index) => {
					if (post.url.includes("europe-west4-aiplatform")) {
						return new Response("global only", { status: 404, headers: { "x-should-retry": "false" } });
					}
					if (index === 1) return new Response("Origin timed out", { status: 524 });
					return sse(post.body.continuationToken ? end : firstSegment);
				});
				const result = await streamGoogleVertex(vertexHydrogen, context, {
					apiKey: "test-key",
					maxTokens: vertexHydrogen.maxTokens ?? undefined,
					providerRetryWait: async () => {},
					fetch,
				}).result();

				const globalUrl = `https://aiplatform.googleapis.com/v1beta1/projects/env-project/locations/global/${vertexModelPath(vertexHydrogen.id)}`;
				const regionalUrl = `https://europe-west4-aiplatform.googleapis.com/v1beta1/projects/env-project/locations/europe-west4/${vertexModelPath(vertexHydrogen.id)}`;
				expect(posts.map(post => post.url)).toEqual([regionalUrl, globalUrl, regionalUrl, globalUrl, globalUrl]);
				expect(posts[3]?.body).toEqual(posts[0]?.body);
				expect(posts[4]?.body).toEqual({ ...posts[3]?.body, continuationToken: "t1" });
				expect(result.content).toEqual([{ type: "text", text: "First last" }]);
			},
		);
	});
});
