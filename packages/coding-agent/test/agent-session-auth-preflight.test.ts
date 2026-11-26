import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { classify, OAuthRefreshUnavailableError, retriable } from "@oh-my-pi/pi-ai/error";
import { registerOAuthProvider, unregisterOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const PROVIDER = "unit-session-auth-preflight";
const SOURCE = "agent-session-auth-preflight-test";

describe("AgentSession request authentication preflight", () => {
	let authStorage: AuthStorage | undefined;
	let session: AgentSession | undefined;

	afterEach(async () => {
		await session?.dispose();
		authStorage?.close();
		unregisterOAuthProviders(SOURCE);
	});

	async function createSession() {
		authStorage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		const bundled = getBundledModel("anthropic", "claude-sonnet-4-5");
		if (!bundled) throw new Error("Expected bundled anthropic model");
		const model = { ...bundled, provider: PROVIDER, id: "preflight-model" };
		const dispatch = vi.fn(() => {
			throw new Error("Authentication failure must stop before provider dispatch");
		});
		const agent = new Agent({
			initialState: { model, systemPrompt: ["Test"], tools: [] },
			streamFn: dispatch,
		});
		const registry = new ModelRegistry(authStorage);
		session = new AgentSession({
			agent,
			modelRegistry: registry,
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false, "todo.enabled": false }),
		});
		const agentStart = vi.fn();
		session.subscribe(event => {
			if (event.type === "agent_start") agentStart();
		});
		return { session, authStorage, dispatch, agentStart };
	}

	it.each([
		{ details: "fetch failed: ECONNRESET", retryable: true },
		{ details: "Connection timeout while refreshing OAuth token", retryable: true },
		{
			details: 'HTTP 403 {"error":{"code":"unsupported_country_region_territory","message":"Country, region, or territory not supported"}}',
			retryable: false,
		},
	])("preserves a failed OAuth refresh before dispatch: $details", async ({ details, retryable }) => {
		const cause = new Error(details);
		let refreshCalls = 0;
		registerOAuthProvider({
			id: PROVIDER,
			name: "Session Auth Preflight",
			sourceId: SOURCE,
			async login() {
				throw new Error("This regression uses an existing stored login");
			},
			async refreshToken() {
				refreshCalls++;
				throw cause;
			},
			getApiKey: credential => credential.access,
		});
		const { session, authStorage, dispatch, agentStart } = await createSession();
		await authStorage.credentials.set(PROVIDER, [
			{ type: "oauth", access: "expired-access", refresh: "stored-refresh", expires: Date.now() - 60_000 },
		]);
		const credential = authStorage.oauth.accounts(PROVIDER)[0];
		if (!credential) throw new Error("Expected stored OAuth credential");
		const storedCredentials = authStorage.credentials.list(PROVIDER);

		const error = await session.prompt("Use my stored login").catch((error: unknown) => error);

		expect(error).toBeInstanceOf(OAuthRefreshUnavailableError);
		expect((error as OAuthRefreshUnavailableError).provider).toBe(PROVIDER);
		expect((error as Error).cause).toBe(cause);
		expect((error as Error).message).toBe(`OAuth token refresh failed for provider ${PROVIDER}: ${details}`);
		expect((error as Error).message).not.toContain("No API key");
		expect(retriable(classify(error))).toBe(retryable);
		expect(refreshCalls).toBe(1);
		expect(authStorage.credentials.has(PROVIDER)).toBe(true);
		expect(authStorage.oauth.accounts(PROVIDER)).toEqual([credential]);
		expect(authStorage.credentials.list(PROVIDER)).toEqual(storedCredentials);
		expect(agentStart).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(session.messages).toEqual([]);
		expect(session.isStreaming).toBe(false);
		expect(await session.modelRegistry.getApiKey(session.model!, session.sessionId)).toBeUndefined();
		expect(authStorage.credentials.list(PROVIDER)).toEqual(storedCredentials);
	});

	it("keeps genuine missing credentials compatible and rejects before dispatch", async () => {
		const { session, authStorage, dispatch, agentStart } = await createSession();

		const error = await session.prompt("No stored login").catch((error: unknown) => error);
		expect(error).toBeInstanceOf(Error);
		expect(error).not.toBeInstanceOf(OAuthRefreshUnavailableError);

		expect(authStorage.credentials.has(PROVIDER)).toBe(false);
		expect(agentStart).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
		expect(session.messages).toEqual([]);
		expect(session.isStreaming).toBe(false);
	});
});
