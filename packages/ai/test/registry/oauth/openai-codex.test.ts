import { afterEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { loginOpenAICodexDevice, openAICodexProfileHook } from "@oh-my-pi/pi-ai/oauth/openai-codex";

afterEach(() => {
	vi.restoreAllMocks();
});

function jwtWithPayload(payload: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
	return `${header}.${body}.sig`;
}

test("accepts Codex login tokens with an email when workspace claims are absent", async () => {
	const access = jwtWithPayload({
		sub: "user-fixture",
		"https://api.openai.com/auth": { user_id: "user-fixture", poid: "org-fixture" },
		"https://api.openai.com/profile": { email: "Fixture@Example.com" },
	});

	const credentials = await openAICodexProfileHook(
		{ access, refresh: "refresh-token", expires: Date.now() + 60_000 },
		{ provider: "openai-codex", phase: "login", raw: {}, fetch },
	);

	expect(credentials.email).toBe("fixture@example.com");
	expect(credentials.accountId).toBeUndefined();
	expect(credentials.orgId).toBeUndefined();
});

test("completes device login when the token has email but no workspace claim", async () => {
	const access = jwtWithPayload({
		sub: "user-fixture",
		"https://api.openai.com/auth": { user_id: "user-fixture", poid: "org-fixture" },
		"https://api.openai.com/profile": { email: "fixture@example.com" },
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (input: string | URL | Request) => {
				const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
				if (url.endsWith("/api/accounts/deviceauth/usercode")) {
					return Response.json({ device_auth_id: "device-auth", user_code: "USER-CODE", interval: -3 });
				}
				if (url.endsWith("/api/accounts/deviceauth/token")) {
					return Response.json({ authorization_code: "authorization-code", code_verifier: "verifier" });
				}
				if (url.endsWith("/oauth/token")) {
					return Response.json({
						access_token: access,
						refresh_token: "refresh-token",
						expires_in: 3600,
					});
				}
				throw new Error(`Unexpected request: ${url}`);
			},
			{ preconnect: fetch.preconnect },
		),
	);

	const credentials = await loginOpenAICodexDevice({});

	expect(credentials.email).toBe("fixture@example.com");
	expect(credentials.accountId).toBeUndefined();
	expect(credentials.orgId).toBeUndefined();
});

test("rejects Codex login tokens without a workspace or email identity", async () => {
	const access = jwtWithPayload({ sub: "user-fixture" });

	await expect(
		openAICodexProfileHook(
			{ access, refresh: "refresh-token", expires: Date.now() + 60_000 },
			{ provider: "openai-codex", phase: "login", raw: {}, fetch },
		),
	).rejects.toMatchObject({ kind: "validation", provider: "openai-codex" });
});

test("imports only workspace-scoped Codex grants and skips an already stored refresh token", async () => {
	const profile = { "https://api.openai.com/profile": { email: "Fixture@Example.com" } };
	const access = jwtWithPayload({
		...profile,
		"https://api.openai.com/auth": { chatgpt_account_id: "workspace-fixture" },
	});
	const unscopedAccess = jwtWithPayload({
		...profile,
		"https://api.openai.com/auth": { poid: "org-fixture" },
	});
	const idToken = jwtWithPayload({
		"https://api.openai.com/auth": { chatgpt_plan_type: "Team" },
	});
	const grants: string[] = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(
			async (_input: string | URL | Request, init?: RequestInit) => {
				const grant = new URLSearchParams(String(init?.body));
				expect(grant.get("grant_type")).toBe("refresh_token");
				const token = grant.get("refresh_token") ?? "";
				grants.push(token);
				if (token === "invalid-fixture") {
					return Response.json({ error: "invalid_grant", error_description: token }, { status: 400 });
				}
				return Response.json({
					access_token: token === "unscoped-fixture" ? unscopedAccess : access,
					id_token: idToken,
					refresh_token: "rotated-fixture",
					expires_in: 3600,
				});
			},
			{ preconnect: fetch.preconnect },
		),
	);

	const store = await SqliteAuthCredentialStore.open(":memory:");
	try {
		const { oauth } = new AuthStorage(store);
		expect(oauth.supportsCodexRefreshTokenImport).toBe(true);
		await expect(oauth.importCodexRefreshToken("invalid-fixture")).rejects.toThrow(
			/^Could not exchange the Codex refresh token$/,
		);
		await expect(oauth.importCodexRefreshToken("unscoped-fixture")).rejects.toThrow("ChatGPT workspace");
		await expect(oauth.importCodexRefreshToken(" ")).rejects.toThrow("Invalid Codex refresh token");
		expect(store.listAuthCredentials("openai-codex")).toHaveLength(0);

		expect(await oauth.importCodexRefreshToken("initial-fixture")).toBe(true);
		const rows = store.listAuthCredentials("openai-codex");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.credential).toMatchObject({
			type: "oauth",
			access,
			refresh: "rotated-fixture",
			accountId: "workspace-fixture",
			orgId: "workspace-fixture",
			orgName: "team",
			email: "fixture@example.com",
		});
		expect(await oauth.importCodexRefreshToken("rotated-fixture")).toBe(false);
		expect(grants).toEqual(["invalid-fixture", "unscoped-fixture", "initial-fixture"]);
		expect(store.listAuthCredentials("openai-codex")).toEqual(rows);
	} finally {
		store.close();
	}
});
