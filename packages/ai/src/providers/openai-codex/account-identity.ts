import { createHash } from "node:crypto";
import { getCodexAccountId, JWT_CLAIM_PATH } from "@oh-my-pi/pi-catalog/wire/codex";
import { getInstallId } from "@oh-my-pi/pi-utils";
import { evictProxyDispatchers } from "../../utils/node-fetch";
import { setAccountProxyRouteResolver, type ProxyRoute } from "../../utils/proxy";

export type CodexAttestationPolicy = "disabled" | "isolated_session" | "native";

export interface CodexCredentialProfile {
	credentialId: number;
	installationId: string;
	identitySeed: string;
	attestationPolicy: CodexAttestationPolicy;
	proxyRouteJson: string | null;
	quarantinedReason: string | null;
	quarantinedUntilMs: number | null;
	createdAt: number;
	updatedAt: number;
}

export interface CodexJwtIdentity {
	accountId?: string;
	userId?: string;
	email?: string;
}

export interface CodexRegisteredAccountProfile {
	profile: CodexCredentialProfile;
	accountId?: string;
	userId?: string;
	email?: string;
	accessToken?: string;
}

export interface CodexAccountIdentityContext {
	credentialId?: number;
	accountId?: string;
	accountKey?: string;
	installationId: string;
	namespace?: string;
	attestationPolicy: CodexAttestationPolicy;
	proxyRouteJson?: string | null;
	quarantinedReason?: string | null;
	quarantinedUntilMs?: number | null;
}

export type CodexScopedUuidKind =
	| "installation"
	| "namespace"
	| "session"
	| "thread"
	| "window"
	| "cache"
	| "attestation_session";

const CODEX_IDENTITY_DOMAIN = "omp:codex-identity:v1";

function sha256Hex(value: string): string {
	return createHash("sha256").update(value, "utf8").digest("hex");
}

function normalizeOptionalString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeEmail(value: unknown): string | undefined {
	const normalized = normalizeOptionalString(value);
	return normalized ? normalized.toLowerCase() : undefined;
}

export function normalizeCodexAttestationPolicy(value: unknown): CodexAttestationPolicy {
	if (value === "native" || value === "isolated_session" || value === "disabled") {
		return value;
	}
	return "disabled";
}

/**
 * Derive a deterministic RFC 4122 UUIDv4 scoped to an account namespace and kind.
 * The same `(namespace, kind, rawValue)` always yields the same UUIDv4 so prompt
 * caching and multi-turn session affinity remain intact within one account while
 * guaranteeing zero identifier overlap across different accounts.
 */
export function deriveCodexScopedUuid(namespace: string, kind: CodexScopedUuidKind, rawValue: string): string {
	const digest = createHash("sha256")
		.update(CODEX_IDENTITY_DOMAIN)
		.update("\0")
		.update(namespace)
		.update("\0")
		.update(kind)
		.update("\0")
		.update(rawValue)
		.digest();
	const bytes = Uint8Array.from(digest.subarray(0, 16));
	// RFC 4122 version 4 and variant 10xx bits.
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	const hex = Buffer.from(bytes).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Extract account, user, and email claims from a ChatGPT OAuth JWT without
 * verifying signatures. Distinguishes sibling seats inside a shared Team workspace.
 */
export function extractCodexJwtIdentity(accessToken: string | undefined): CodexJwtIdentity {
	if (!accessToken) return {};
	try {
		const parts = accessToken.split(".");
		if (parts.length !== 3) return {};
		const payloadRaw = Buffer.from(parts[1] ?? "", "base64url").toString("utf8");
		const payload = JSON.parse(payloadRaw) as Record<string, unknown>;
		const auth = payload[JWT_CLAIM_PATH] as Record<string, unknown> | undefined;
		const profile = payload["https://api.openai.com/profile"] as Record<string, unknown> | undefined;
		const accountId = normalizeOptionalString(auth?.chatgpt_account_id) ?? getCodexAccountId(accessToken);
		const userId =
			normalizeOptionalString(auth?.chatgpt_user_id) ??
			normalizeOptionalString(auth?.user_id) ??
			normalizeOptionalString(payload.sub);
		const email = normalizeEmail(profile?.email ?? payload.email);
		return { accountId, userId, email };
	} catch {
		const accountId = getCodexAccountId(accessToken);
		return accountId ? { accountId } : {};
	}
}

interface IndexedCodexProfile {
	profile: CodexCredentialProfile;
	accountId?: string;
	userId?: string;
	email?: string;
	bearerHash?: string;
}

const profilesByCredentialId = new Map<number, IndexedCodexProfile>();
const profilesByBearerHash = new Map<string, IndexedCodexProfile>();
const profilesByAccountUser = new Map<string, IndexedCodexProfile>();
const profilesByAccountId = new Map<string, IndexedCodexProfile[]>();

function accountUserIndexKeys(entry: { accountId?: string; userId?: string; email?: string }): string[] {
	const keys: string[] = [];
	if (entry.accountId && entry.userId) keys.push(`${entry.accountId}\0uid:${entry.userId}`);
	if (entry.accountId && entry.email) keys.push(`${entry.accountId}\0email:${entry.email}`);
	return keys;
}

function unindexProfile(existing: IndexedCodexProfile): void {
	profilesByCredentialId.delete(existing.profile.credentialId);
	if (existing.bearerHash && profilesByBearerHash.get(existing.bearerHash) === existing) {
		profilesByBearerHash.delete(existing.bearerHash);
	}
	for (const key of accountUserIndexKeys(existing)) {
		if (profilesByAccountUser.get(key) === existing) {
			profilesByAccountUser.delete(key);
		}
	}
	if (existing.accountId) {
		const list = profilesByAccountId.get(existing.accountId);
		if (list) {
			const remaining = list.filter(item => item !== existing);
			if (remaining.length > 0) {
				profilesByAccountId.set(existing.accountId, remaining);
			} else {
				profilesByAccountId.delete(existing.accountId);
			}
		}
	}
}

export function registerCodexAccountProfile(entry: CodexRegisteredAccountProfile): void {
	const previous = profilesByCredentialId.get(entry.profile.credentialId);
	if (previous) unindexProfile(previous);

	const jwt = extractCodexJwtIdentity(entry.accessToken);
	const indexed: IndexedCodexProfile = {
		profile: { ...entry.profile },
		accountId: normalizeOptionalString(entry.accountId) ?? jwt.accountId,
		userId: normalizeOptionalString(entry.userId) ?? jwt.userId,
		email: normalizeEmail(entry.email) ?? jwt.email,
		bearerHash: entry.accessToken ? sha256Hex(entry.accessToken) : undefined,
	};

	profilesByCredentialId.set(indexed.profile.credentialId, indexed);
	if (indexed.bearerHash) {
		profilesByBearerHash.set(indexed.bearerHash, indexed);
	}
	for (const key of accountUserIndexKeys(indexed)) {
		profilesByAccountUser.set(key, indexed);
	}
	if (indexed.accountId) {
		const list = profilesByAccountId.get(indexed.accountId) ?? [];
		list.push(indexed);
		profilesByAccountId.set(indexed.accountId, list);
	}
}

export function unregisterCodexAccountProfile(credentialId: number): void {
	const existing = profilesByCredentialId.get(credentialId);
	if (existing) unindexProfile(existing);
	evictProxyDispatchers(`openai-codex:cred:${credentialId}`);
}

/**
 * Reconcile the in-process Codex profile registry with a store snapshot for all
 * active `openai-codex` OAuth rows.
 */
export function syncCodexAccountProfiles(entries: readonly CodexRegisteredAccountProfile[]): void {
	const activeIds = new Set<number>();
	for (const entry of entries) {
		activeIds.add(entry.profile.credentialId);
		registerCodexAccountProfile(entry);
	}
	for (const credentialId of Array.from(profilesByCredentialId.keys())) {
		if (!activeIds.has(credentialId)) {
			unregisterCodexAccountProfile(credentialId);
		}
	}
}

export function resetCodexAccountProfilesForTesting(): void {
	profilesByCredentialId.clear();
	profilesByBearerHash.clear();
	profilesByAccountUser.clear();
	profilesByAccountId.clear();
}

export function lookupCodexAccountProfile(query: {
	credentialId?: number;
	accountId?: string;
	apiKey?: string;
	userId?: string;
	email?: string;
}): CodexCredentialProfile | undefined {
	if (query.credentialId !== undefined) {
		const byId = profilesByCredentialId.get(query.credentialId);
		if (byId) return byId.profile;
	}
	if (query.apiKey) {
		const byBearer = profilesByBearerHash.get(sha256Hex(query.apiKey));
		if (byBearer) return byBearer.profile;
	}
	const jwt = extractCodexJwtIdentity(query.apiKey);
	const accountId = normalizeOptionalString(query.accountId) ?? jwt.accountId;
	const userId = normalizeOptionalString(query.userId) ?? jwt.userId;
	const email = normalizeEmail(query.email) ?? jwt.email;
	for (const key of accountUserIndexKeys({ accountId, userId, email })) {
		const byUser = profilesByAccountUser.get(key);
		if (byUser) return byUser.profile;
	}
	if (accountId) {
		const candidates = profilesByAccountId.get(accountId);
		if (candidates && candidates.length === 1) {
			return candidates[0]!.profile;
		}
	}
	return undefined;
}

/**
 * Resolve the per-account Codex identity (installation id, scoping namespace,
 * proxy account key, attestation policy) for any outbound Codex request.
 */
export function resolveCodexAccountIdentity(options: {
	credentialId?: number;
	accountId?: string;
	apiKey?: string;
	userId?: string;
	email?: string;
	baseInstallId?: string;
}): CodexAccountIdentityContext {
	const baseInstallId = options.baseInstallId ?? getInstallId();
	const jwt = extractCodexJwtIdentity(options.apiKey);
	const accountId = normalizeOptionalString(options.accountId) ?? jwt.accountId;
	const userId = normalizeOptionalString(options.userId) ?? jwt.userId;
	const email = normalizeEmail(options.email) ?? jwt.email;
	const profile = lookupCodexAccountProfile({
		credentialId: options.credentialId,
		accountId,
		apiKey: options.apiKey,
		userId,
		email,
	});

	if (profile) {
		return {
			credentialId: profile.credentialId,
			accountId,
			accountKey: `openai-codex:cred:${profile.credentialId}`,
			installationId: profile.installationId,
			namespace: profile.identitySeed,
			attestationPolicy: profile.attestationPolicy,
			proxyRouteJson: profile.proxyRouteJson,
			quarantinedReason: profile.quarantinedReason,
			quarantinedUntilMs: profile.quarantinedUntilMs,
		};
	}

	if (accountId) {
		const discriminator = userId ?? email;
		const accountKey = discriminator
			? `openai-codex:acct:${accountId}:${sha256Hex(discriminator).slice(0, 16)}`
			: `openai-codex:acct:${accountId}`;
		return {
			accountId,
			accountKey,
			installationId: deriveCodexScopedUuid(baseInstallId, "installation", accountKey),
			namespace: deriveCodexScopedUuid(baseInstallId, "namespace", accountKey),
			attestationPolicy: "disabled",
		};
	}

	const tokenAccountKey = options.apiKey ? `openai-codex:tok:${sha256Hex(options.apiKey).slice(0, 16)}` : undefined;
	return {
		accountKey: tokenAccountKey,
		installationId: baseInstallId,
		attestationPolicy: "disabled",
	};
}

export function scopeCodexSessionId(rawSessionId: string, namespace: string | undefined): string {
	return namespace ? deriveCodexScopedUuid(namespace, "session", rawSessionId) : rawSessionId;
}

export function scopeCodexPromptCacheKey(
	rawCacheKey: string | undefined,
	rawSessionId: string | undefined,
	namespace: string | undefined,
): string | undefined {
	if (!rawCacheKey) return undefined;
	if (!namespace) return rawCacheKey;
	if (rawSessionId && rawCacheKey === rawSessionId) {
		return deriveCodexScopedUuid(namespace, "session", rawSessionId);
	}
	return deriveCodexScopedUuid(namespace, "cache", rawCacheKey);
}

export function buildCodexMetadataSessionMapKey(
	rawSessionId: string,
	identity: Pick<CodexAccountIdentityContext, "namespace" | "accountKey">,
): string {
	const prefix = identity.namespace ?? identity.accountKey;
	return prefix ? `${prefix}:${rawSessionId}` : rawSessionId;
}

export function deriveCodexAttestationSessionId(accountKey: string, namespace?: string): string {
	return deriveCodexScopedUuid(namespace ?? accountKey, "attestation_session", accountKey);
}

function parseStoredProxyRoute(raw: string | null | undefined): ProxyRoute | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const mode = (parsed as { mode?: unknown }).mode;
		if (mode === "direct") return { mode: "direct" };
		if (mode === "proxy" && typeof (parsed as { url?: unknown }).url === "string") {
			return { mode: "proxy", url: (parsed as { url: string }).url };
		}
	} catch {
		return undefined;
	}
	return undefined;
}

setAccountProxyRouteResolver((provider, accountKey) => {
	if (provider && provider !== "openai-codex") return undefined;
	const credMatch = /^openai-codex:cred:(\d+)$/.exec(accountKey);
	if (credMatch) {
		const profile = profilesByCredentialId.get(Number(credMatch[1]))?.profile;
		return parseStoredProxyRoute(profile?.proxyRouteJson);
	}
	return undefined;
});
