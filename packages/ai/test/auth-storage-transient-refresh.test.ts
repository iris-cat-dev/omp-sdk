/** Request authentication preserves failures to refresh retained OAuth credentials. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as AIError from "@oh-my-pi/pi-ai/error";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";

const ENV_KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN"] as const;

const expiredOAuth = () => ({
	type: "oauth" as const,
	access: "expired-access",
	refresh: "refresh-1",
	expires: Date.now() - 60_000,
});

describe("AuthStorage retained OAuth refresh failure", () => {
	const saved: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
	let storage: AuthStorage | undefined;

	beforeEach(() => {
		for (const key of ENV_KEYS) {
			saved[key] = process.env[key];
			delete process.env[key];
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
		storage?.close();
		oauthUtils.unregisterOAuthProviders("auth-storage-retained-refresh-test");
		storage = undefined;
		for (const key of ENV_KEYS) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
	});

	const open = async (): Promise<AuthStorage> => {
		storage = new AuthStorage(await SqliteAuthCredentialStore.open(":memory:"));
		return storage;
	};

	it.each([
		{ phase: "preflight", details: "fetch failed: ECONNRESET", retryable: true },
		{ phase: "preflight", details: "Connection timeout", retryable: true },
		{ phase: "preflight", details: 'HTTP 403 {"error":{"code":"unsupported_country_region_territory"}}', retryable: false },
		{ phase: "final", details: "fetch failed: ECONNRESET", retryable: true },
		{ phase: "final", details: 'HTTP 403 {"error":{"code":"unsupported_country_region_territory"}}', retryable: false },
		{ phase: "final", details: "Unexpected OAuth service response", retryable: false },
	])("preserves retained credentials and the $phase failure: $details", async ({ phase, details, retryable }) => {
		const provider = "unit-retained-refresh-failure";
		const cause = new Error(details);
		let refreshCalls = 0;
		let bearerCalls = 0;
		oauthUtils.registerOAuthProvider({
			id: provider,
			name: "Retained Refresh Failure",
			sourceId: "auth-storage-retained-refresh-test",
			async login() {
				throw new Error("The regression uses a stored login");
			},
			async refreshToken() {
				refreshCalls++;
				throw cause;
			},
			getApiKey(credential) {
				bearerCalls++;
				// Providers can exchange/validate their bearer while shaping request auth.
				if (phase === "final") throw cause;
				return credential.access;
			},
		});
		const auth = await open();
		await auth.credentials.set(provider, [{
			...expiredOAuth(),
			expires: phase === "preflight" ? Date.now() - 60_000 : Date.now() + 3_600_000,
		}]);
		const retained = auth.credentials.list(provider);

		const error = await auth.keys.getWithCredential(provider, "request").catch((error: unknown) => error);

		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect((error as Error).cause).toBe(cause);
		expect((error as Error).message).toBe(`OAuth token refresh failed for provider ${provider}: ${details}`);
		expect(AIError.retriable(AIError.classify(error))).toBe(retryable);
		expect(auth.credentials.list(provider)).toEqual(retained);
		expect(auth.credentials.has(provider)).toBe(true);
		if (phase === "preflight") {
			expect(refreshCalls).toBe(1);
			expect(bearerCalls).toBe(0);
		} else {
			expect(refreshCalls).toBe(0);
			expect(bearerCalls).toBeGreaterThan(0);
		}
		expect(await auth.keys.get(provider, "probe")).toBeUndefined();
		expect(auth.credentials.list(provider)).toEqual(retained);
	});

	it("rejects request resolution with a retryable error and keeps the credential", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		const refresh = vi
			.spyOn(oauthUtils, "refreshOAuthToken")
			.mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
			.mockResolvedValue({ access: "fresh-access", refresh: "refresh-2", expires: Date.now() + 3_600_000 });

		const error = await auth.keys.getWithCredential("anthropic", "session").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect(AIError.retriable(AIError.classify(error))).toBe(true);
		expect(auth.credentials.has("anthropic")).toBe(true);

		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("fresh-access");
		expect(refresh).toHaveBeenCalledTimes(2);
	});

	it("lets availability probes treat a transient refresh failure as unavailable", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error("fetch failed: ECONNRESET"));

		expect(await auth.keys.get("anthropic", "session")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(true);
	});

	it.each([
		"fetch failed: ECONNRESET",
		'HTTP 403 {"error":{"code":"unsupported_country_region_territory"}}',
	])("surfaces a restricted account pool's refresh failure: %s", async details => {
		const auth = await open();
		await auth.credentials.set("anthropic", [{ ...expiredOAuth(), accountId: "acc-a" }]);
		auth.sessions.restrict("anthropic", "child", ["account:acc-a"]);
		const cause = new Error(details);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(cause);

		const error = await auth.keys.getWithCredential("anthropic", "child").catch((err: unknown) => err);
		expect(error).toBeInstanceOf(AIError.OAuthRefreshUnavailableError);
		expect((error as Error).cause).toBe(cause);
		expect(auth.credentials.has("anthropic")).toBe(true);
	});

	it.each([
		"fetch failed: ECONNRESET",
		'HTTP 403 {"error":{"code":"unsupported_country_region_territory"}}',
	])("still uses a stored API key after a retained OAuth refresh failure: %s", async details => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth(), { type: "api_key", key: "sk-fallback" }]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(new Error(details));

		expect((await auth.keys.getWithCredential("anthropic", "session"))?.apiKey).toBe("sk-fallback");
	});

	it("returns no key when the grant disappears during eager refresh", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockImplementation(async () => {
			await auth.credentials.remove("anthropic");
			throw new Error("fetch failed: ECONNRESET");
		});

		expect(await auth.keys.getWithCredential("anthropic", "request")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(false);
	});

	it("returns no key when the grant disappears during final credential resolution", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [{ ...expiredOAuth(), expires: Date.now() + 3_600_000 }]);
		vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async () => {
			await auth.credentials.remove("anthropic");
			throw new Error('HTTP 403 {"error":{"code":"unsupported_country_region_territory"}}');
		});

		expect(await auth.keys.getWithCredential("anthropic", "request")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(false);
	});

	it("discards an earlier refresh failure when a later pass disables the grant", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [{ ...expiredOAuth(), expires: Date.now() + 3_600_000 }]);
		const exchange = vi.spyOn(oauthUtils, "getOAuthApiKey")
			.mockRejectedValueOnce(new Error("fetch failed: ECONNRESET"))
			.mockRejectedValue(new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'));

		expect(await auth.keys.getWithCredential("anthropic", "request")).toBeUndefined();
		expect(exchange).toHaveBeenCalledTimes(2);
		expect(auth.credentials.has("anthropic")).toBe(false);
	});

	it("reports no key after a definitive refresh failure disables the only credential", async () => {
		const auth = await open();
		await auth.credentials.set("anthropic", [expiredOAuth()]);
		vi.spyOn(oauthUtils, "refreshOAuthToken").mockRejectedValue(
			new Error('HTTP 400 invalid_grant {"error":"invalid_grant"}'),
		);

		expect(await auth.keys.getWithCredential("anthropic", "session")).toBeUndefined();
		expect(auth.credentials.has("anthropic")).toBe(false);
	});
});
