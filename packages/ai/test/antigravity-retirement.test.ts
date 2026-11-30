import { expect, mock, test } from "bun:test";
import { AuthBrokerRefresher } from "@oh-my-pi/pi-ai/auth-broker";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { ProviderDisabledError } from "@oh-my-pi/pi-ai/error";
import { generateGeminiCliImage, generateImage } from "@oh-my-pi/pi-ai/images";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import { getOAuthProviders, registerOAuthProvider, unregisterOAuthProvider } from "@oh-my-pi/pi-ai/registry/oauth";
import { stream, streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const PROVIDER = "google-antigravity";
const CONTEXT: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const CLI_MODEL = buildModel({
	id: "gemini-test",
	name: "Gemini CLI",
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://gemini-cli.test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10_000,
	maxTokens: 1_000,
});
const RETIRED_MODEL: Model<"google-gemini-cli"> = { ...CLI_MODEL, provider: PROVIDER };
const EXPIRED_CREDENTIAL: OAuthCredential = {
	type: "oauth",
	access: "old-access",
	refresh: "old-refresh",
	expires: 1,
	projectId: "retired-project",
	email: "legacy@example.com",
};

test("retired OAuth and key paths never refresh, resolve config, or probe; the stored account can still be removed", async () => {
	const store = await SqliteAuthCredentialStore.open(":memory:");
	const refresh = mock(async () => EXPIRED_CREDENTIAL);
	const config = mock(async () => "config-key");
	const usage = mock(async () => null);
	const completionProbe = mock(async () => ({ ok: true }));
	const auth = new AuthStorage(store, { refreshOAuthCredential: refresh, configValueResolver: config });
	try {
		await store.upsertAuthCredential(PROVIDER, EXPIRED_CREDENTIAL);
		const before = store.listAuthCredentials(PROVIDER);
		const id = before[0].id;
		await auth.credentials.reload();
		await expect(auth.keys.get(PROVIDER)).resolves.toBeUndefined();
		await expect(auth.oauth.access(PROVIDER)).resolves.toBeUndefined();
		await expect(auth.oauth.accessById(PROVIDER, id, { forceRefresh: true })).resolves.toBeUndefined();
		await expect(auth.oauth.accessAll(PROVIDER, { forceRefresh: true })).resolves.toEqual([]);
		await expect(auth.oauth.refresh(id)).rejects.toBeInstanceOf(ProviderDisabledError);
		await expect(
			auth.oauth.refreshStored(PROVIDER, { credentialId: id, credentialFromRow: row => row, refresh }),
		).rejects.toBeInstanceOf(ProviderDisabledError);

		auth.usage.setProvider(PROVIDER, { id: PROVIDER, fetchUsage: usage });
		expect(auth.usage.providerFor(PROVIDER)).toBeUndefined();
		await expect(auth.usage.reports({ provider: PROVIDER })).resolves.toEqual([]);
		await expect(auth.health.check({ completionProbe })).resolves.toEqual([]);
		await new AuthBrokerRefresher({ storage: auth }).tick();

		auth.keys.setConfig(PROVIDER, "retired-config-reference");
		expect(auth.keys.source(PROVIDER)).toBeUndefined();
		await expect(auth.keys.peek(PROVIDER, { includeExpired: true })).resolves.toBeUndefined();
		await expect(auth.keys.getWithCredential(PROVIDER)).rejects.toBeInstanceOf(ProviderDisabledError);
		expect(refresh).not.toHaveBeenCalled();
		expect(config).not.toHaveBeenCalled();
		expect(usage).not.toHaveBeenCalled();
		expect(completionProbe).not.toHaveBeenCalled();
		expect(auth.credentials.list(PROVIDER)).toEqual(before);
		expect(store.listAuthCredentials(PROVIDER)).toEqual(before);
		await expect(auth.credentials.removeById(PROVIDER, id)).resolves.toBe(true);
	} finally {
		auth.close();
	}
});

test("new Antigravity login fails before invoking callbacks, including an extension registering the old id", async () => {
	const auth = await AuthStorage.create(":memory:");
	const login = mock(async () => "extension-key");
	const onAuth = mock(() => {});
	registerOAuthProvider({ id: PROVIDER, name: "Retired alias", login });
	try {
		const ids = getOAuthProviders().map(provider => provider.id);
		expect(ids).not.toContain(PROVIDER);
		expect(ids).toContain("google-gemini-cli");
		await expect(auth.oauth.login(PROVIDER, { onAuth, onPrompt: async () => "" })).rejects.toBeInstanceOf(
			ProviderDisabledError,
		);
		expect(onAuth).not.toHaveBeenCalled();
		expect(login).not.toHaveBeenCalled();
	} finally {
		unregisterOAuthProvider(PROVIDER);
		auth.close();
	}
});

test("held Antigravity models are rejected before header, key, or fetch callbacks can run", async () => {
	const fetch = mock(async () => new Response(null, { status: 500 }));
	const apiKey = mock(async () => "supplied-key");
	const resolveHeaders = mock(async () => ({ Authorization: "supplied-key" }));
	const model = { ...RETIRED_MODEL, resolveHeaders };
	const staticOptions = { apiKey: JSON.stringify({ token: "supplied-key", projectId: "p" }), fetch };
	expect(() => stream(model, CONTEXT, staticOptions)).toThrow(ProviderDisabledError);
	expect(() => streamSimple(model, CONTEXT, { apiKey, fetch })).toThrow(ProviderDisabledError);
	expect(() => streamGoogleGeminiCli(model, CONTEXT, staticOptions)).toThrow(ProviderDisabledError);
	await expect(generateImage(model, { prompt: "cat" }, { apiKey, fetch })).rejects.toBeInstanceOf(
		ProviderDisabledError,
	);
	await expect(generateGeminiCliImage(model, { prompt: "cat" }, { apiKey, fetch })).rejects.toBeInstanceOf(
		ProviderDisabledError,
	);
	expect(resolveHeaders).not.toHaveBeenCalled();
	expect(apiKey).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

test("gateway refuses held Antigravity chat and image models without dispatching upstream", async () => {
	const auth = await AuthStorage.create(":memory:");
	const fetch = mock(async () => new Response(null, { status: 500 }));
	auth.keys.setRuntime(PROVIDER, "runtime-key");
	const router = createAuthGatewayRouter({ storage: auth, resolveModel: () => RETIRED_MODEL, fetch });
	try {
		const requests = [
			["/v1/chat/completions", { model: RETIRED_MODEL.id, messages: [{ role: "user", content: "hi" }] }],
			["/v1/images/generations", { model: RETIRED_MODEL.id, prompt: "cat" }],
		] as const;
		for (const [route, body] of requests) {
			const response = await router.route(
				new Request(`http://gateway.test${route}`, { method: "POST", body: JSON.stringify(body) }),
				"test",
			);
			expect(response.status).toBe(403);
			expect(await response.text()).toContain(PROVIDER);
		}
		expect(fetch).not.toHaveBeenCalled();
	} finally {
		router.close();
		auth.close();
	}
});

test.each([
	["google-gemini-cli", "google-gemini-cli", "/v1internal:streamGenerateContent", "Authorization"],
	["google", "google-generative-ai", "/models/gemini-test:streamGenerateContent", "x-goog-api-key"],
	["google-vertex", "google-vertex", "/publishers/google/models/gemini-test:streamGenerateContent", "x-goog-api-key"],
] as const)("still dispatches %s through its own transport", async (provider, api, expectedPath, authHeader) => {
	const model: Model<typeof api> = { ...CLI_MODEL, provider, api };
	const apiKey = api === "google-gemini-cli" ? JSON.stringify({ token: "cli-token", projectId: "p" }) : "api-key";
	const fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : input);
		expect(url.pathname).toContain(expectedPath);
		const headers = new Headers(init?.headers);
		expect(headers.get(authHeader)).toBe(api === "google-gemini-cli" ? "Bearer cli-token" : "api-key");
		const data = { candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] };
		const chunk = api === "google-gemini-cli" ? { response: data } : data;
		return new Response(`data: ${JSON.stringify(chunk)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
	});
	const result = await stream(model, CONTEXT, { apiKey, fetch }).result();
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "text", text: "OK" }]);
});

test("catalog-only retirements still permit an explicitly configured provider credential", async () => {
	const auth = await AuthStorage.create(":memory:");
	try {
		auth.keys.setRuntime("wandb", "wandb-proxy-key");
		expect(await auth.keys.getWithCredential("wandb")).toMatchObject({ apiKey: "wandb-proxy-key" });
	} finally {
		auth.close();
	}
});
