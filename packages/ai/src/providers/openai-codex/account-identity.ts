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

type ProfileIndex = Map<string, CodexCredentialProfile | null>;

interface ProfileSnapshot {
	byKey: Map<string, CodexCredentialProfile>;
	byBearer: ProfileIndex;
	byUser: ProfileIndex;
	byWorkspace: ProfileIndex;
}

const profileSnapshots = new Map<symbol, ProfileSnapshot>();

function profileAccountKey(profile: CodexCredentialProfile): string {
	return `openai-codex:profile:${profile.installationId}`;
}

function indexProfile(index: ProfileIndex, key: string, profile: CodexCredentialProfile): void {
	const previous = index.get(key);
	index.set(key, previous === undefined || previous?.installationId === profile.installationId ? profile : null);
}

/** Replace only this store's snapshot. All credential row ids are local to their SQLite database. */
export function syncCodexAccountProfiles(owner: symbol, entries: readonly CodexRegisteredAccountProfile[]): void {
	const previous = profileSnapshots.get(owner);
	profileSnapshots.delete(owner);
	if (entries.length > 0) {
		const snapshot: ProfileSnapshot = {
			byKey: new Map(),
			byBearer: new Map(),
			byUser: new Map(),
			byWorkspace: new Map(),
		};
		for (const entry of entries) {
			const profile = entry.profile;
			snapshot.byKey.set(profileAccountKey(profile), profile);
			if (entry.accessToken) indexProfile(snapshot.byBearer, sha256Hex(entry.accessToken), profile);
			const jwt = extractCodexJwtIdentity(entry.accessToken);
			const accountId = normalizeOptionalString(entry.accountId) ?? jwt.accountId;
			if (!accountId) continue;
			indexProfile(snapshot.byWorkspace, accountId, profile);
			const userId = normalizeOptionalString(entry.userId) ?? jwt.userId;
			const email = normalizeEmail(entry.email) ?? jwt.email;
			if (userId) indexProfile(snapshot.byUser, `${accountId}\0uid:${userId}`, profile);
			if (email) indexProfile(snapshot.byUser, `${accountId}\0email:${email}`, profile);
		}
		profileSnapshots.set(owner, snapshot);
	}
	if (!previous) return;
	for (const key of previous.byKey.keys()) {
		if (!findProfile("byKey", key)) evictProxyDispatchers(key);
	}
}

/** A bearer or claim can match more than one store; never pick a different profile arbitrarily. */
function findProfile(index: keyof ProfileSnapshot, key: string): CodexCredentialProfile | null | undefined {
	let match: CodexCredentialProfile | undefined;
	for (const snapshot of profileSnapshots.values()) {
		const candidate = snapshot[index].get(key);
		if (candidate === undefined) continue;
		if (candidate === null || (match && match.installationId !== candidate.installationId)) return null;
		// Use the most recently synchronized copy if the same database is open more than once.
		match = candidate;
	}
	return match;
}

function lookupCodexAccountProfile(
	tokenHash: string | undefined,
	accountId: string | undefined,
	userId: string | undefined,
	email: string | undefined,
): CodexCredentialProfile | undefined {
	const byBearer = tokenHash ? findProfile("byBearer", tokenHash) : undefined;
	if (byBearer !== undefined) return byBearer ?? undefined;
	if (!accountId) return undefined;
	const byUserId = userId ? findProfile("byUser", `${accountId}\0uid:${userId}`) : undefined;
	if (byUserId !== undefined) return byUserId ?? undefined;
	if (email) return findProfile("byUser", `${accountId}\0email:${email}`) ?? undefined;
	// A workspace id alone is not evidence that an unknown bearer belongs to a known seat.
	return !tokenHash && !userId ? (findProfile("byWorkspace", accountId) ?? undefined) : undefined;
}

/**
 * Resolve the per-account Codex identity (installation id, scoping namespace,
 * proxy account key, attestation policy) for any outbound Codex request.
 */
export function resolveCodexAccountIdentity(options: {
	profile?: CodexCredentialProfile | null;
	accountId?: string;
	apiKey?: string;
	userId?: string;
	email?: string;
	baseInstallId?: string;
}): CodexAccountIdentityContext {
	const jwt = extractCodexJwtIdentity(options.apiKey);
	const accountId = normalizeOptionalString(options.accountId) ?? jwt.accountId;
	const userId = normalizeOptionalString(options.userId) ?? jwt.userId;
	const email = normalizeEmail(options.email) ?? jwt.email;
	const tokenHash = options.apiKey && !options.profile ? sha256Hex(options.apiKey) : undefined;
	const profile = options.profile ?? lookupCodexAccountProfile(tokenHash, accountId, userId, email);

	if (profile) {
		return {
			credentialId: profile.credentialId,
			accountId,
			accountKey: profileAccountKey(profile),
			installationId: profile.installationId,
			namespace: profile.identitySeed,
			attestationPolicy: profile.attestationPolicy,
			proxyRouteJson: profile.proxyRouteJson,
			quarantinedReason: profile.quarantinedReason,
			quarantinedUntilMs: profile.quarantinedUntilMs,
		};
	}
	const baseInstallId = options.baseInstallId ?? getInstallId();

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

	const tokenAccountKey = tokenHash ? `openai-codex:tok:${tokenHash.slice(0, 16)}` : undefined;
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

setAccountProxyRouteResolver((provider, accountKey, routes) => {
	if (provider && provider !== "openai-codex") return undefined;
	const profile = findProfile("byKey", accountKey);
	if (!profile) return undefined;
	// Desktop route selectors address a row in the host's database, not a connection pool.
	const rowSelector = `openai-codex:cred:${profile.credentialId}`;
	if (routes && Object.hasOwn(routes, rowSelector)) return routes[rowSelector];
	return parseStoredProxyRoute(profile.proxyRouteJson);
});
