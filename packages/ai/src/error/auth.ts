import { isRetiredProvider } from "@oh-my-pi/pi-catalog/compat/behavior";
import { attach, classify, create, Flag } from "./flags";

/**
 * No API key / credential was available to dispatch a request.
 *
 * The default message preserves the historical `"No API key for provider: X"`
 * wording, which {@link Flag.AuthFailed}'s regex (`no api key`) keys off — but
 * the flag is also attached structurally so classification never depends on the
 * exact phrasing.
 */
export class MissingApiKeyError extends Error {
	readonly provider: string | undefined;

	constructor(provider?: string, message?: string) {
		super(message ?? (provider ? `No API key for provider: ${provider}` : "No API key available"));
		this.name = "MissingApiKeyError";
		this.provider = provider;
		attach(this, create(Flag.AuthFailed));
	}
}

/** Of the catalog-only exclusions, only Antigravity is also blocked at runtime. */
export function isProviderAccessRetired(provider: string): boolean {
	return provider === "google-antigravity" && isRetiredProvider(provider);
}

/** The provider no longer accepts login, credential use, or outbound requests. */
export class ProviderDisabledError extends MissingApiKeyError {
	readonly status = 403;

	constructor(provider: string) {
		super(provider, `Provider ${provider} has been retired`);
		this.name = "ProviderDisabledError";
	}
}

/** Reject even when the caller already holds credentials or a model. */
export function assertProviderEnabled(provider: string): void {
	if (isProviderAccessRetired(provider)) throw new ProviderDisabledError(provider);
}

/**
 * Every usable OAuth credential for a provider failed to refresh while the
 * stored credentials remain intact. The original failure is kept as `cause`,
 * including its classification: network failures can retry, while region or
 * access rejections remain non-retryable.
 */
export class OAuthRefreshUnavailableError extends Error {
	readonly provider: string;

	constructor(provider: string, cause: unknown) {
		super(
			`OAuth token refresh failed for provider ${provider}: ${cause instanceof Error ? cause.message : String(cause)}`,
			{ cause },
		);
		this.name = "OAuthRefreshUnavailableError";
		this.provider = provider;
		attach(this, classify(cause));
	}
}

/** A user-facing login flow required an `onPrompt` callback that was not supplied. */
export class OnPromptRequiredError extends Error {
	constructor(providerLabel: string) {
		super(`${providerLabel} login requires onPrompt callback`);
		this.name = "OnPromptRequiredError";
	}
}

/** An interactive login asked for an API key but the user supplied an empty value. */
export class ApiKeyRequiredError extends Error {
	constructor(message = "API key is required") {
		super(message);
		this.name = "ApiKeyRequiredError";
	}
}

/**
 * A user cancelled an interactive login / device flow. Classified as an abort
 * so it is never surfaced as a retryable transient failure.
 */
export class LoginCancelledError extends Error {
	constructor(message = "Login cancelled") {
		super(message);
		this.name = "LoginCancelledError";
		attach(this, create(Flag.Abort));
	}
}
