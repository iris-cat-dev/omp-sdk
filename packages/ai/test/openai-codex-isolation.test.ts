import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "@oh-my-pi/pi-utils/sqlite-driver";
import { AuthStorage } from "../src/auth-storage";
import { SqliteAuthCredentialStore } from "../src/auth/sqlite-credential-store";
import { isAuthRetryableError } from "../src/error/auth-classify";
import {
	isCodexAccountDeactivatedError,
	isCodexCyberPolicyError,
	isCodexDeactivatedWorkspaceError,
} from "../src/error/flags";
import {
	deriveCodexScopedUuid,
	resolveCodexAccountIdentity,
	scopeCodexPromptCacheKey,
	scopeCodexSessionId,
	syncCodexAccountProfiles,
} from "../src/providers/openai-codex/account-identity";
import { getCodexAttestationHeader, setCodexAttestationProvider } from "../src/providers/openai-codex-attestation";
import { createOpenAICodexCompatibilityMetadata } from "../src/providers/openai-codex-responses";
import {
	getCodexProviderSessionState,
	resetOpenAICodexHistoryAfterCompaction,
} from "../src/providers/openai-codex-state";
import {
	getProxyForProvider,
	ProxyPolicyController,
	ProxyStrictError,
	withProxyAccount,
	withProxyInit,
	withProxyPolicy,
} from "../src/utils/proxy";

function createTestJwt(accountId: string, email: string, userId = `user_${email}`): string {
	const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(
		JSON.stringify({
			sub: userId,
			"https://api.openai.com/auth": {
				chatgpt_account_id: accountId,
				chatgpt_user_id: userId,
			},
			"https://api.openai.com/profile": { email },
		}),
	).toString("base64url");
	return `${header}.${payload}.sig`;
}

describe("Codex multi-account isolation (omp-sdk)", () => {
	const profileOwner = Symbol();
	it("isolates installation_id, session_id, thread_id, window_id, and prompt_cache_key across accounts while keeping single-account cache affinity", () => {
		const tokenA = createTestJwt("acct_A", "a@example.test");
		const tokenB = createTestJwt("acct_B", "b@example.test");
		const tokenB2 = createTestJwt("acct_B", "b2@example.test"); // Same Team workspace, different seat!

		syncCodexAccountProfiles(profileOwner, [
			{
				profile: {
					credentialId: 1,
					installationId: "11111111-1111-4111-8111-111111111111",
					identitySeed: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
					attestationPolicy: "disabled",
					proxyRouteJson: null,
					quarantinedReason: null,
					quarantinedUntilMs: null,
					createdAt: 1,
					updatedAt: 1,
				},
				accountId: "acct_A",
				email: "a@example.test",
				accessToken: tokenA,
			},
			{
				profile: {
					credentialId: 2,
					installationId: "22222222-2222-4222-8222-222222222222",
					identitySeed: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
					attestationPolicy: "disabled",
					proxyRouteJson: null,
					quarantinedReason: null,
					quarantinedUntilMs: null,
					createdAt: 1,
					updatedAt: 1,
				},
				accountId: "acct_B",
				email: "b@example.test",
				accessToken: tokenB,
			},
			{
				profile: {
					credentialId: 3,
					installationId: "33333333-3333-4333-8333-333333333333",
					identitySeed: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
					attestationPolicy: "disabled",
					proxyRouteJson: null,
					quarantinedReason: null,
					quarantinedUntilMs: null,
					createdAt: 1,
					updatedAt: 1,
				},
				accountId: "acct_B",
				email: "b2@example.test",
				accessToken: tokenB2,
			},
		]);

		const idA = resolveCodexAccountIdentity({ apiKey: tokenA });
		const idB = resolveCodexAccountIdentity({ apiKey: tokenB });
		const idB2 = resolveCodexAccountIdentity({ apiKey: tokenB2 });

		expect(idA.installationId).toBe("11111111-1111-4111-8111-111111111111");
		expect(idB.installationId).toBe("22222222-2222-4222-8222-222222222222");
		expect(idB2.installationId).toBe("33333333-3333-4333-8333-333333333333");
		expect(idB.accountKey).not.toBe(idB2.accountKey);

		// Same local session across different accounts gets completely disjoint UUIDv4s.
		const sessionA1 = scopeCodexSessionId("local-session-1", idA.namespace);
		const sessionA1Again = scopeCodexSessionId("local-session-1", idA.namespace);
		const sessionA2 = scopeCodexSessionId("local-session-2", idA.namespace);
		const sessionB1 = scopeCodexSessionId("local-session-1", idB.namespace);

		expect(sessionA1).toBe(sessionA1Again); // Prompt cache preserved within account
		expect(sessionA1).not.toBe(sessionA2); // Distinct sessions stay distinct (no over-convergence)
		expect(sessionA1).not.toBe(sessionB1); // Cross-account zero overlap
		expect(scopeCodexPromptCacheKey("local-session-1", "local-session-1", idA.namespace)).toBe(sessionA1);

		// Shared ProviderSessionState map keeps metadataSessions isolated per account.
		const providerSessionState = new Map();
		const metaA = createOpenAICodexCompatibilityMetadata({
			sessionId: "local-session-1",
			providerSessionState,
			requestKind: "compaction",
			includeInstallationHeader: true,
			accountId: "acct_A",
			apiKey: tokenA,
		});
		const metaB = createOpenAICodexCompatibilityMetadata({
			sessionId: "local-session-1",
			providerSessionState,
			requestKind: "compaction",
			includeInstallationHeader: true,
			accountId: "acct_B",
			apiKey: tokenB,
		});

		expect(metaA.headers["x-codex-installation-id"]).toBe("11111111-1111-4111-8111-111111111111");
		expect(metaB.headers["x-codex-installation-id"]).toBe("22222222-2222-4222-8222-222222222222");
		expect(metaA.headers["session-id"]).not.toBe(metaB.headers["session-id"]);
		expect(metaA.headers["thread-id"]).not.toBe(metaB.headers["thread-id"]);
		expect(metaA.headers["x-codex-window-id"]).not.toBe(metaB.headers["x-codex-window-id"]);
		expect(metaA.headers["x-codex-turn-metadata"]).toContain("11111111-1111-4111-8111-111111111111");
		expect(metaB.headers["x-codex-turn-metadata"]).toContain("22222222-2222-4222-8222-222222222222");
		expect(metaA.clientMetadata.session_id).toBe(metaA.headers["session-id"]);
		expect(metaB.clientMetadata.session_id).toBe(metaB.headers["session-id"]);

		const compaction = {
			operationId: "rewrite",
			trigger: "auto",
			reason: "context_limit",
			phase: "pre_turn",
			strategy: "memento",
		} as const;
		const sessionId = "local-session-1";
		const readMetadata = (apiKey: string) =>
			createOpenAICodexCompatibilityMetadata({ sessionId, apiKey, providerSessionState, requestKind: "turn" })
				.headers;
		resetOpenAICodexHistoryAfterCompaction({ sessionId, providerSessionState, compaction });
		const afterA = readMetadata(tokenA);
		const afterB = readMetadata(tokenB);
		expect(afterA["x-codex-window-id"]).not.toBe(metaA.headers["x-codex-window-id"]);
		expect(afterB["x-codex-window-id"]).not.toBe(metaB.headers["x-codex-window-id"]);
		expect(afterA["thread-id"]).toBe(metaA.headers["thread-id"]);
		getCodexProviderSessionState(providerSessionState)?.releaseSession?.(sessionId);
		expect(readMetadata(tokenA)["thread-id"]).not.toBe(afterA["thread-id"]);
		expect(readMetadata(tokenB)["thread-id"]).not.toBe(afterB["thread-id"]);
	});

	it("disables macOS DeviceCheck attestation by default and isolates session id when isolated_session is opted in", async () => {
		const seenContexts: Array<{ sessionId?: string } | undefined> = [];
		setCodexAttestationProvider(async ctx => {
			seenContexts.push(ctx);
			return `att:${ctx?.sessionId ?? "native"}`;
		});

		try {
			const tokenDisabled = createTestJwt("acct_disabled", "d@example.test");
			const tokenIsolated = createTestJwt("acct_isolated", "i@example.test");
			syncCodexAccountProfiles(profileOwner, [
				{
					profile: {
						credentialId: 10,
						installationId: deriveCodexScopedUuid("seed", "installation", "10"),
						identitySeed: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
						attestationPolicy: "disabled",
						proxyRouteJson: null,
						quarantinedReason: null,
						quarantinedUntilMs: null,
						createdAt: 1,
						updatedAt: 1,
					},
					accountId: "acct_disabled",
					accessToken: tokenDisabled,
				},
				{
					profile: {
						credentialId: 11,
						installationId: deriveCodexScopedUuid("seed", "installation", "11"),
						identitySeed: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
						attestationPolicy: "isolated_session",
						proxyRouteJson: null,
						quarantinedReason: null,
						quarantinedUntilMs: null,
						createdAt: 1,
						updatedAt: 1,
					},
					accountId: "acct_isolated",
					accessToken: tokenIsolated,
				},
			]);

			expect(await getCodexAttestationHeader("acct_disabled", tokenDisabled)).toBeUndefined();
			const isolated = await getCodexAttestationHeader("acct_isolated", tokenIsolated);
			expect(isolated).toMatch(/^att:[0-9a-f-]{36}$/);
			expect(seenContexts).toHaveLength(1);
		} finally {
			setCodexAttestationProvider(undefined);
		}
	});

	it("blocks cyber_policy from auth-retry rotation and detects deactivated_workspace / account_deactivated", () => {
		const cyberErr = new Error(
			"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)",
		);
		expect(isCodexCyberPolicyError(cyberErr)).toBe(true);
		expect(isAuthRetryableError(cyberErr)).toBe(false);

		const team402 = Object.assign(new Error('{"detail":{"code":"deactivated_workspace"}}'), { status: 402 });
		expect(isCodexDeactivatedWorkspaceError(team402)).toBe(true);

		const banned = Object.assign(new Error("account_deactivated: Your account has been deactivated"), {
			status: 403,
		});
		expect(isCodexAccountDeactivatedError(banned)).toBe(true);
	});

	it("enforces ProxyStrictError fail-closed and per-account proxy routing", () => {
		const controller = new ProxyPolicyController({
			enabled: true,
			default: { mode: "proxy", url: "http://default-isp.example:8080/" },
			providers: {
				"openai-codex": { mode: "proxy", url: "http://codex-isp.example:8080/" },
			},
			accounts: {
				"openai-codex:cred:7": { mode: "proxy", url: "http://acct7-isp.example:8080/" },
			},
		});

		withProxyPolicy(controller, () => {
			expect(withProxyAccount("openai-codex", "openai-codex:cred:7", () => getProxyForProvider())).toBe(
				"http://acct7-isp.example:8080/",
			);
			expect(withProxyAccount("openai-codex", "openai-codex:cred:8", () => getProxyForProvider())).toBe(
				"http://codex-isp.example:8080/",
			);
			expect(() =>
				withProxyInit("://malformed-url", undefined, "http://codex-isp.example:8080/", { strict: true }),
			).toThrow(ProxyStrictError);
		});
	});

	const tempDirs: string[] = [];
	afterEach(() => {
		syncCodexAccountProfiles(profileOwner, []);
		for (const dir of tempDirs.splice(0)) {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("creates independent SQLite v9 profiles per Codex account, blocks cyber_policy rotation, quarantines Team 402 workspaces together, and purges profiles on delete", async () => {
		// Use an on-disk store to exercise the same lifecycle as the SDK host.
		const dir = mkdtempSync(path.join(os.tmpdir(), "omp-sdk-codex-v9-"));
		tempDirs.push(dir);
		const dbPath = path.join(dir, "agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		try {
			const tokenTeam1 = createTestJwt("team_dead", "seat1@team.test", "uid_seat1");
			const tokenTeam2 = createTestJwt("team_dead", "seat2@team.test", "uid_seat2");
			const tokenPersonal = createTestJwt("personal_ok", "me@personal.test", "uid_me");
			const expires = Date.now() + 3_600_000;

			await store.upsertAuthCredential("openai-codex", {
				type: "oauth",
				access: tokenTeam1,
				refresh: "rt_team1",
				expires,
				accountId: "team_dead",
				email: "seat1@team.test",
			});
			await store.upsertAuthCredential("openai-codex", {
				type: "oauth",
				access: tokenTeam2,
				refresh: "rt_team2",
				expires,
				accountId: "team_dead",
				email: "seat2@team.test",
			});
			await store.upsertAuthCredential("openai-codex", {
				type: "oauth",
				access: tokenPersonal,
				refresh: "rt_personal",
				expires,
				accountId: "personal_ok",
				email: "me@personal.test",
			});

			const rows = store.listAuthCredentials("openai-codex");
			expect(rows).toHaveLength(3);
			const profiles = rows.map(row => store.getCredentialProfile(row.id));
			expect(profiles.every(p => p !== null)).toBe(true);
			// Every Codex credential gets its own independent installation_id and identity_seed.
			expect(new Set(profiles.map(p => p!.installationId)).size).toBe(3);
			expect(new Set(profiles.map(p => p!.identitySeed)).size).toBe(3);
			// In-process identity lookup reflects the stored profile automatically.
			expect(resolveCodexAccountIdentity({ apiKey: tokenTeam1 }).installationId).toBe(profiles[0]!.installationId);
			expect(resolveCodexAccountIdentity({ apiKey: tokenTeam2 }).installationId).toBe(profiles[1]!.installationId);

			const authStorage = new AuthStorage(store, { usageProviderResolver: () => undefined });
			await authStorage.credentials.reload();
			// 1. cyber_policy must NEVER rotate onto sibling accounts.
			const cyberRotation = await authStorage.limits.rotate("openai-codex", "sess-cyber", {
				apiKey: tokenTeam1,
				credentialId: rows[0]!.id,
				error: new Error(
					"Codex error event: This content was flagged for possible cybersecurity risk. (code=cyber_policy)",
				),
			});
			expect(cyberRotation.switched).toBe(false);

			// 2. Team 402 deactivated_workspace quarantines BOTH team_dead seats while allowing switch to personal_ok.
			const team402Rotation = await authStorage.limits.rotate("openai-codex", "sess-team402", {
				apiKey: tokenTeam1,
				credentialId: rows[0]!.id,
				error: Object.assign(new Error('{"detail":{"code":"deactivated_workspace"}}'), { status: 402 }),
			});
			expect(team402Rotation.switched).toBe(true);
			expect(store.getCredentialProfile(rows[0]!.id)?.quarantinedReason).toBe("team_deactivated");
			expect(store.getCredentialProfile(rows[1]!.id)?.quarantinedReason).toBe("team_deactivated");
			expect(store.getCredentialProfile(rows[2]!.id)?.quarantinedReason).toBeNull();
			expect((await authStorage.oauth.access("openai-codex", "sess-team402"))?.accessToken).toBe(tokenPersonal);

			// 3. Deleting a credential atomically purges its auth_credential_profiles row.
			expect(await store.deleteAuthCredential(rows[0]!.id, "deleted by user")).toBe(true);
			expect(store.getCredentialProfile(rows[0]!.id)).toBeNull();
			expect(await store.deleteAuthCredential(rows[2]!.id, "deleted by user")).toBe(true);
			expect(await authStorage.oauth.access("openai-codex", "sess-team402")).toBeUndefined();
		} finally {
			store.close();
		}
	});

	it("keeps identity and stored proxy routes independent when two stores have the same row id", async () => {
		const a = new SqliteAuthCredentialStore(new Database(":memory:"));
		const b = new SqliteAuthCredentialStore(new Database(":memory:"));
		const tokenA = createTestJwt("acct_db_a", "a@db.test");
		const tokenB = createTestJwt("acct_db_b", "b@db.test");
		const insert = (store: SqliteAuthCredentialStore, access: string, host: string) =>
			store.upsertAuthCredential("openai-codex", {
				type: "oauth",
				access,
				refresh: host,
				expires: Date.now() + 60_000,
			});
		try {
			const [rowA] = await insert(a, tokenA, "proxy-a");
			const [rowB] = await insert(b, tokenB, "proxy-b");
			expect(rowA!.id).toBe(rowB!.id);
			a.setCredentialProxyRoute(rowA!.id, '{"mode":"proxy","url":"http://proxy-a.test"}');
			b.setCredentialProxyRoute(rowB!.id, '{"mode":"proxy","url":"http://proxy-b.test"}');
			const idA = resolveCodexAccountIdentity({ apiKey: tokenA });
			const idB = resolveCodexAccountIdentity({ apiKey: tokenB });
			expect(idA.installationId).toBe(a.getCredentialProfile(rowA!.id)!.installationId);
			expect(idB.installationId).toBe(b.getCredentialProfile(rowB!.id)!.installationId);
			expect(idA.accountKey).not.toBe(idB.accountKey);
			const controller = new ProxyPolicyController({ enabled: true });
			withProxyPolicy(controller, () => {
				expect(getProxyForProvider("openai-codex", idA.accountKey)).toBe("http://proxy-a.test/");
				expect(getProxyForProvider("openai-codex", idB.accountKey)).toBe("http://proxy-b.test/");
			});
			b.close();
			expect(resolveCodexAccountIdentity({ apiKey: tokenA }).installationId).toBe(idA.installationId);
			expect(resolveCodexAccountIdentity({ apiKey: tokenB }).installationId).not.toBe(idB.installationId);
		} finally {
			a.close();
			b.close();
		}
	});
});
