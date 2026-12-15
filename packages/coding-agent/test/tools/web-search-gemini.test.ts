import { Database } from "@oh-my-pi/pi-utils/sqlite-driver";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, type FetchImpl, type Model, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { USER_AGENT } from "@oh-my-pi/pi-utils";
import { serializeCloudflareCredential } from "@oh-my-pi/pi-catalog/wire/cloudflare";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { GeminiProvider, searchGemini } from "@oh-my-pi/pi-coding-agent/web/search/providers/gemini";

const SSE_RESPONSE =
	'data: {"response":{"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini answer"}]}}],"modelVersion":"gemini-2.5-flash"}}\n\n';
const DEVELOPER_SSE_RESPONSE =
	'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Developer answer"}]},"groundingMetadata":{"webSearchQueries":["latest Bun version"],"groundingChunks":[{"web":{"uri":"https://bun.sh","title":"Bun"}}],"groundingSupports":[{"segment":{"text":"Developer answer"},"groundingChunkIndices":[0]}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4,"totalTokenCount":7},"modelVersion":"gemini-2.5-flash"}\n\n';
const DEVELOPER_SSE_RESPONSE_WITHOUT_MODEL =
	'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Developer answer"}]},"groundingMetadata":{"webSearchQueries":["latest Bun version"],"groundingChunks":[{"web":{"uri":"https://bun.sh","title":"Bun"}}],"groundingSupports":[{"segment":{"text":"Developer answer"},"groundingChunkIndices":[0]}]}}],"usageMetadata":{"promptTokenCount":3,"candidatesTokenCount":4,"totalTokenCount":7}}\n\n';
function geminiDeveloperModel(
	id: string,
	provider = "google",
	baseUrl = "https://generativelanguage.googleapis.com/v1beta",
): Model<"google-generative-ai"> {
	return buildModel({
		id,
		name: id,
		api: "google-generative-ai",
		provider,
		baseUrl,
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

function geminiOAuthModel(id: string): Model<"google-gemini-cli"> {
	return buildModel({
		id,
		name: id,
		api: "google-gemini-cli",
		provider: "google-gemini-cli",
		baseUrl: "https://cloudcode-pa.googleapis.com",
		reasoning: false,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	});
}

const developerModel = geminiDeveloperModel("gemini-2.5-flash");
const oauthModel = geminiOAuthModel("gemini-2.5-flash");

type CapturedRequest = {
	url: string;
	headers: Record<string, string>;
	body: Record<string, unknown> | null;
};

describe("searchGemini tools serialization", () => {
	let capturedRequest: CapturedRequest | null = null;

	let oauthAuthStorage: AuthStorage;
	let apiKeyAuthStorage: AuthStorage;
	let oauthRegistry: ModelRegistry;
	let apiKeyRegistry: ModelRegistry;

	beforeEach(() => {
		oauthAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		vi.spyOn(oauthAuthStorage.oauth, "access").mockResolvedValue({
			accessToken: "test-access-token",
			projectId: "test-project",
		});
		apiKeyAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		apiKeyAuthStorage.keys.setRuntime("google", "test-gemini-api-key");
		oauthRegistry = new ModelRegistry(oauthAuthStorage);
		apiKeyRegistry = new ModelRegistry(apiKeyAuthStorage);
	});

	function mockGeminiFetch(responseText = SSE_RESPONSE): FetchImpl {
		capturedRequest = null;
		return (url, init) => {
			const headers = new Headers(init?.headers);
			capturedRequest = {
				url: String(url),
				headers: Object.fromEntries(headers.entries()),
				body: init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : null,
			};
			return Promise.resolve(
				new Response(responseText, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};
	}

	afterEach(() => {
		capturedRequest = null;
		vi.restoreAllMocks();
		oauthAuthStorage.close();
		apiKeyAuthStorage.close();
	});

	function makeParams(query: string, model: Model = oauthModel, modelRegistry = oauthRegistry) {
		return {
			query,
			authStorage: modelRegistry.authStorage,
			model,
			modelRegistry,
			system_prompt: "Gemini test prompt",
		};
	}

	it("treats a standard Google developer API key as available", () => {
		const provider = new GeminiProvider();
		expect(provider.isAvailable(apiKeyAuthStorage, developerModel)).toBe(true);
	});

	it("routes API key auth through the developer API with Google Search grounding", async () => {
		const fetchMock = mockGeminiFetch(DEVELOPER_SSE_RESPONSE);
		const response = await searchGemini({
			...makeParams("developer api", developerModel, apiKeyRegistry),
			fetch: fetchMock,
		});

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(capturedRequest?.headers["x-goog-api-key"]).toBe("test-gemini-api-key");
		expect(capturedRequest?.body).toMatchObject({
			tools: [{ googleSearch: {} }],
		});
		expect(response).toMatchObject({
			answer: "Developer answer",
			sources: [{ title: "Bun", url: "https://bun.sh" }],
			searchQueries: ["latest Bun version"],
			usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
		});
	});

	it("rotates credentials for the selected developer model without changing its wire id", async () => {
		const authorizationHeaders: string[] = [];
		const requestUrls: string[] = [];
		let requestCount = 0;
		vi.spyOn(apiKeyRegistry, "getApiKeyWithCredentialForProvider")
			.mockResolvedValueOnce({ apiKey: "initial-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "refreshed-gemini-key" })
			.mockResolvedValueOnce({ apiKey: "rotated-gemini-key" });
		const rotateSpy = vi.spyOn(apiKeyAuthStorage.limits, "rotate").mockResolvedValue({ switched: true });
		const fetchMock: FetchImpl = (url, init) => {
			requestCount += 1;
			requestUrls.push(String(url));
			authorizationHeaders.push(new Headers(init?.headers).get("x-goog-api-key") ?? "");
			if (requestCount < 3) return Promise.resolve(new Response("unauthorized", { status: 401 }));
			return Promise.resolve(
				new Response(DEVELOPER_SSE_RESPONSE, {
					status: 200,
					headers: { "Content-Type": "text/event-stream" },
				}),
			);
		};
		const selectedModel = geminiDeveloperModel("gemini-selected");

		const response = await searchGemini({
			...makeParams("credential rotation", selectedModel, apiKeyRegistry),
			fetch: fetchMock,
		});

		expect(authorizationHeaders).toEqual(["initial-gemini-key", "refreshed-gemini-key", "rotated-gemini-key"]);
		expect(requestUrls).toEqual([
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-selected:streamGenerateContent?alt=sse",
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-selected:streamGenerateContent?alt=sse",
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-selected:streamGenerateContent?alt=sse",
		]);
		expect(rotateSpy).toHaveBeenCalledTimes(1);
		expect(response.answer).toBe("Developer answer");
	});

	it("routes Cloudflare AI Gateway auth through AuthStorage without leaking a Google API key", async () => {
		const gatewayAuthStorage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		gatewayAuthStorage.keys.setRuntime(
			"cloudflare-ai-gateway",
			serializeCloudflareCredential({ token: "test-cloudflare-key", accountId: "account", gatewayId: "gateway" }),
		);
		const gatewayRegistry = new ModelRegistry(gatewayAuthStorage);
		const gatewayModel = geminiDeveloperModel(
			"gemini-2.5-flash",
			"cloudflare-ai-gateway",
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta",
		);
		const fetchMock = mockGeminiFetch(DEVELOPER_SSE_RESPONSE);

		expect(new GeminiProvider().isAvailable(gatewayAuthStorage, gatewayModel)).toBe(true);
		await searchGemini({
			...makeParams("gateway", gatewayModel, gatewayRegistry),
			fetch: fetchMock,
		});
		gatewayAuthStorage.close();

		expect(capturedRequest?.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/account/gateway/google-ai-studio/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
		);
		expect(capturedRequest?.headers["cf-aig-authorization"]).toBe("Bearer test-cloudflare-key");
		expect(capturedRequest?.headers["x-goog-api-key"]).toBeUndefined();
	});

	it("redacts the active credential from Gemini API errors", async () => {
		let thrown: unknown;
		try {
			await searchGemini({
				...makeParams("redaction", developerModel, apiKeyRegistry),
				fetch: () =>
					Promise.resolve(
						new Response("upstream echoed test-gemini-api-key", {
							status: 418,
						}),
					),
			});
		} catch (error) {
			thrown = error;
		}

		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("[redacted]");
		expect((thrown as Error).message).not.toContain("test-gemini-api-key");
	});

	it("normalizes query directive aliases to canonical Google forms in the grounding request", async () => {
		const fetchMock = mockGeminiFetch();
		await searchGemini({
			...makeParams("k8s domain:kubernetes.io since:2024"),
			fetch: fetchMock,
		});

		expect(capturedRequest).not.toBeNull();
		const request = capturedRequest?.body?.request as Record<string, unknown>;
		expect(request).toMatchObject({
			contents: [{ role: "user", parts: [{ text: "k8s site:kubernetes.io after:2024-01-01" }] }],
		});
	});

	it("leaves directive-free queries untouched in the developer API request", async () => {
		const fetchMock = mockGeminiFetch(DEVELOPER_SSE_RESPONSE);
		await searchGemini({
			...makeParams("plain query with no operators", developerModel, apiKeyRegistry),
			fetch: fetchMock,
		});

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.body).toMatchObject({
			contents: [{ role: "user", parts: [{ text: "plain query with no operators" }] }],
		});
	});

	it("uses the selected developer API model and reports it when modelVersion is absent", async () => {
		const fetchMock = mockGeminiFetch(DEVELOPER_SSE_RESPONSE_WITHOUT_MODEL);
		const selectedModel = geminiDeveloperModel("gemini-3.5-flash");
		const response = await searchGemini({
			...makeParams("developer api configured", selectedModel, apiKeyRegistry),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse",
		);
		expect(response.model).toBe("gemini-3.5-flash");
	});

	it("uses the selected OAuth model in the Cloud Code request body", async () => {
		const fetchMock = mockGeminiFetch();
		const selectedModel = geminiOAuthModel("gemini-3.5-flash");
		await searchGemini({
			...makeParams("oauth configured", selectedModel),
			fetch: fetchMock,
		});

		expect(capturedRequest?.url).toBe("https://cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-3.5-flash",
		});
	});

	it("does not expose retired Antigravity search or resolve its stored OAuth credentials", async () => {
		const retiredModel: Model<"google-gemini-cli"> = {
			...oauthModel,
			provider: "google-antigravity",
			baseUrl: "https://daily-cloudcode-pa.googleapis.com",
		};
		const provider = new GeminiProvider();
		const hasOAuth = vi
			.spyOn(oauthAuthStorage.credentials, "hasOAuth")
			.mockImplementation(providerId => providerId === "google-antigravity");
		vi.spyOn(oauthAuthStorage.keys, "source").mockReturnValue(undefined);

		expect(provider.isAvailable(oauthAuthStorage)).toBe(false);
		expect(hasOAuth).not.toHaveBeenCalledWith("google-antigravity");
		expect(provider.isAvailable(oauthAuthStorage, retiredModel)).toBe(false);
		expect(provider.isExplicitlyAvailable(oauthAuthStorage, retiredModel)).toBe(false);
		await expect(
			searchGemini({ ...makeParams("retired provider", retiredModel), fetch: mockGeminiFetch() }),
		).rejects.toThrow('Provider "google-antigravity" has been retired.');
		expect(oauthAuthStorage.oauth.access).not.toHaveBeenCalled();
		expect(capturedRequest).toBeNull();
	});

	it("sends default googleSearch tool when no passthrough payloads are provided", async () => {
		const fetchMock = mockGeminiFetch();
		await searchGemini({ ...makeParams("default tools"), fetch: fetchMock });

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.body?.request).toMatchObject({
			tools: [{ googleSearch: {} }],
		});
		expect(capturedRequest?.body).toMatchObject({
			model: "gemini-2.5-flash",
		});
	});

	it("passes through googleSearch payload into googleSearch tool", async () => {
		const fetchMock = mockGeminiFetch();
		await searchGemini({
			...makeParams("google payload"),
			google_search: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } },
			fetch: fetchMock,
		});

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.body?.request).toMatchObject({
			tools: [{ googleSearch: { dynamicRetrievalConfig: { mode: "MODE_DYNAMIC" } } }],
		});
	});

	it("includes codeExecution and urlContext tools when provided", async () => {
		const fetchMock = mockGeminiFetch();
		await searchGemini({
			...makeParams("extended tools"),
			code_execution: {},
			url_context: { allowedDomains: ["example.com"] },
			fetch: fetchMock,
		});

		expect(capturedRequest).not.toBeNull();
		expect(capturedRequest?.body?.request).toMatchObject({
			tools: [{ googleSearch: {} }, { codeExecution: {} }, { urlContext: { allowedDomains: ["example.com"] } }],
		});
	});

	it("resolves Google grounding proxy URLs in both sources and citations", async () => {
		const proxyUrl = "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc";
		const responseText = `data: ${JSON.stringify({
			candidates: [
				{
					content: { role: "model", parts: [{ text: "Grounded answer" }] },
					groundingMetadata: {
						groundingChunks: [{ web: { uri: proxyUrl, title: "Example" } }],
						groundingSupports: [{ segment: { text: "Grounded answer" }, groundingChunkIndices: [0] }],
					},
				},
			],
		})}\n\n`;
		const methods: string[] = [];
		const fetchMock: FetchImpl = (_url, init) => {
			methods.push(init?.method ?? "GET");
			if (init?.method === "HEAD") {
				return Promise.resolve(
					new Response(null, {
						status: 302,
						headers: { location: "https://example.com/article" },
					}),
				);
			}
			return Promise.resolve(new Response(responseText, { status: 200 }));
		};

		const response = await searchGemini({
			...makeParams("grounding redirect", developerModel, apiKeyRegistry),
			fetch: fetchMock,
		});

		expect(methods).toEqual(["POST", "HEAD"]);
		expect(response.sources).toEqual([{ title: "Example", url: "https://example.com/article" }]);
		expect(response.citations).toEqual([
			{ title: "Example", url: "https://example.com/article", citedText: "Grounded answer" },
		]);
	});

	it("rejects a successful Gemini response with no answer or grounding results", async () => {
		await expect(
			searchGemini({
				...makeParams("empty", developerModel, apiKeyRegistry),
				fetch: mockGeminiFetch("data: {}\n\n"),
			}),
		).rejects.toThrow("Gemini API returned an empty grounded response");
	});
});

describe("searchGemini on the Google AI Ultra plan", () => {
	const devBase = "https://generativelanguage.googleapis.com/v1beta";
	const planModel: Model<"google-interactions"> = buildModel({
		id: "gemini-3.5-flash-lite",
		name: "Gemini 3.5 Flash-Lite",
		api: "google-interactions",
		provider: "google-ai-ultra",
		baseUrl: devBase,
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
	const event = (body: object) => `event: x\ndata: ${JSON.stringify(body)}\n\n`;
	const cited = "Größte Städte: Wien";
	const searchCall = event({
		event_type: "step.delta",
		index: 0,
		delta: { type: "google_search_call", arguments: { queries: ["größte Städte Österreich"] } },
	});
	const output = [
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Größte Städte: " } }),
		event({ event_type: "step.delta", index: 1, delta: { type: "text", text: "Wien, Graz." } }),
		event({
			event_type: "step.delta",
			index: 1,
			delta: {
				type: "text_annotation_delta",
				annotations: [
					{
						type: "url_citation",
						url: "https://example.at/wien",
						title: "example.at",
						start_index: 0,
						// Offsets are UTF-8 bytes: three two-byte letters precede the span's end.
						end_index: Buffer.byteLength(cited),
					},
				],
			},
		}),
	].join("");
	const completed = event({
		event_type: "interaction.completed",
		interaction: {
			status: "completed",
			model: "gemini-3.5-flash-lite",
			usage: {
				total_input_tokens: 15,
				total_output_tokens: 111,
				total_tokens: 126,
				grounding_tool_count: [{ type: "google_search", count: 2 }],
			},
		},
	});

	let storage: AuthStorage;
	let registry: ModelRegistry;
	beforeEach(() => {
		storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")));
		storage.keys.setRuntime("google-ai-ultra", "plan-token");
		registry = new ModelRegistry(storage);
	});
	afterEach(() => storage.close());

	function search(body: string, onRequest?: (url: string, init: RequestInit | undefined) => void) {
		const fetch: FetchImpl = (url, init) => {
			onRequest?.(String(url), init);
			return Promise.resolve(new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }));
		};
		return searchGemini({ query: "Städte", authStorage: storage, model: planModel, modelRegistry: registry, fetch });
	}

	it("grounds through the per-user quota method and cites UTF-8 byte spans", async () => {
		expect(new GeminiProvider().isAvailable(storage, planModel)).toBe(true);
		let url = "";
		let headers = new Headers();
		let body: unknown;
		const response = await search(searchCall + output + completed, (requestUrl, init) => {
			url = requestUrl;
			headers = new Headers(init?.headers);
			body = JSON.parse(String(init?.body));
		});

		expect(url).toBe(`${devBase}/interactions:createPerUserQuota`);
		expect(headers.get("authorization")).toBe("Bearer plan-token");
		expect(headers.get("user-agent")).toBe(USER_AGENT);
		expect(body).toMatchObject({ model: "gemini-3.5-flash-lite", tools: [{ type: "google_search" }] });
		expect(response).toMatchObject({
			answer: "Größte Städte: Wien, Graz.",
			sources: [{ title: "example.at", url: "https://example.at/wien" }],
			citations: [{ title: "example.at", url: "https://example.at/wien", citedText: cited }],
			searchQueries: ["größte Städte Österreich"],
			usage: { inputTokens: 15, outputTokens: 111, totalTokens: 126, searchRequests: 2 },
		});
	});

	it("rejects a stream cut off before the interaction completed", async () => {
		await expect(search(searchCall + output)).rejects.toThrow("Gemini stream ended before the interaction completed");
	});
});
