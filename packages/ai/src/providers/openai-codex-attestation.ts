import {
	deriveCodexAttestationSessionId,
	resolveCodexAccountIdentity,
} from "./openai-codex/account-identity";

export interface CodexAttestationContext {
	accountId?: string;
	accountKey?: string;
	sessionId?: string;
}

/** Host integration boundary for just-in-time `x-oai-attestation` values. */
export type CodexAttestationProvider = (context?: CodexAttestationContext) => Promise<string | undefined>;

let codexAttestationProvider: CodexAttestationProvider | undefined;

/** Install the process-wide just-in-time Codex attestation provider. */
export function setCodexAttestationProvider(provider: CodexAttestationProvider | undefined): void {
	codexAttestationProvider = provider;
}

/**
 * Resolve an attestation only for ChatGPT-OAuth credentials whose account
 * profile explicitly allows it (`isolated_session` or `native`). Defaults to
 * `disabled` so multi-account setups never leak a shared physical DeviceCheck
 * fingerprint across accounts.
 */
export async function getCodexAttestationHeader(
	accountId: string | undefined,
	apiKey?: string,
): Promise<string | undefined> {
	if (!accountId || !codexAttestationProvider) return undefined;
	const identity = resolveCodexAccountIdentity({ accountId, apiKey });
	if (identity.attestationPolicy === "disabled") return undefined;
	try {
		if (identity.attestationPolicy === "isolated_session") {
			return await codexAttestationProvider({
				accountId,
				accountKey: identity.accountKey,
				sessionId: deriveCodexAttestationSessionId(identity.accountKey ?? accountId, identity.namespace),
			});
		}
		return await codexAttestationProvider({
			accountId,
			accountKey: identity.accountKey,
		});
	} catch {
		return undefined;
	}
}
