import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { logger, prompt, sanitizeText } from "@oh-my-pi/pi-utils";
import composerPredictionPrompt from "../prompts/system/composer-prediction-user.md" with { type: "text" };
import type { AgentSession } from "./agent-session";

/** Reply the prediction prompt asks for when the model has no confident guess. */
const SKIP_REPLY = "NO_PREDICTION";
/** Longer replies are rambling, not a message the user would type; drop them. */
const MAX_PREDICTION_LENGTH = 500;
/** Leaves room for a short reasoning pass on effort models. */
const PREDICTION_MAX_TOKENS = 1024;
const PREDICTION_DEADLINE_MS = 15_000;
const WRAPPING_QUOTES = /^(?:"([^"]*)"|“([^“”]*)”|`([^`]*)`)$/;

export interface ComposerPredictionSource {
	session: AgentSession;
	model: Model;
	lastMessage: AgentMessage | undefined;
	/** Journal identity, not the provider-facing session id. */
	sessionId: string;
	sessionFile: string | undefined;
	/** Entry the request branched from; its usage is recorded there. */
	leafId: string | null;
}

export function captureComposerPredictionSource(session: AgentSession): ComposerPredictionSource | undefined {
	const model = session.model;
	if (!model || session.isStreaming || session.isCompacting || session.isSessionTransitioning) return undefined;
	return {
		session,
		model,
		lastMessage: session.messages.at(-1),
		sessionId: session.sessionManager.getSessionId(),
		sessionFile: session.sessionFile,
		leafId: session.sessionManager.getLeafId(),
	};
}

export function isComposerPredictionCurrent(source: ComposerPredictionSource): boolean {
	const { session } = source;
	return (
		session.model === source.model &&
		!session.isStreaming &&
		!session.isCompacting &&
		!session.isSessionTransitioning &&
		session.sessionManager.getSessionId() === source.sessionId &&
		session.sessionFile === source.sessionFile &&
		session.messages.at(-1) === source.lastMessage
	);
}

/** Normalize a reply to one line, or discard it when the model skipped, rambled, or replied with nothing usable. */
export function parseComposerPrediction(reply: string): string | undefined {
	let text = sanitizeText(reply).replace(/\s+/g, " ").trim();
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	if (!text || text.includes(SKIP_REPLY) || text.length > MAX_PREDICTION_LENGTH) return undefined;
	return text;
}

/** Predict through the session's prompt-cache lineage without adding chat messages or running tools. */
export async function runComposerPrediction(
	source: ComposerPredictionSource,
	cancel: AbortSignal,
	deadlineMs = PREDICTION_DEADLINE_MS,
): Promise<string | undefined> {
	if (cancel.aborted || !isComposerPredictionCurrent(source)) return undefined;
	const signal = AbortSignal.any([cancel, AbortSignal.timeout(Math.min(deadlineMs, PREDICTION_DEADLINE_MS))]);
	const { promise: cancelled, resolve } = Promise.withResolvers<undefined>();
	const onAbort = () => resolve(undefined);
	signal.addEventListener("abort", onAbort, { once: true });
	const inference = async () => {
		const { session } = source;
		try {
			const { replyText, assistantMessage } = await session.runEphemeralTurn({
				promptText: prompt.render(composerPredictionPrompt, { skip: SKIP_REPLY }),
				// Providers key caches on reasoning. Minimize only through per-message controls, and send
				// the cap only when it leaves the active model's reasoning parameters unchanged.
				maxTokens: session.ephemeralMaxTokensPreservesRequest() ? PREDICTION_MAX_TOKENS : undefined,
				minimizeEffort: true,
				signal,
			});
			// Providers may finish despite cancellation. Account for the completed request even if it is too late to show.
			try {
				session.sessionManager.appendModelUsage(
					{
						purpose: "composer-prediction",
						api: assistantMessage.api,
						provider: assistantMessage.provider,
						model: assistantMessage.model,
						usage: assistantMessage.usage,
						stopReason: assistantMessage.stopReason,
					},
					{ sessionId: source.sessionId, parentId: source.leafId },
				);
			} catch (error) {
				logger.debug("Failed to persist composer prediction usage", { error: String(error) });
			}
			if (signal.aborted || !isComposerPredictionCurrent(source)) return undefined;
			return parseComposerPrediction(replyText);
		} catch (error) {
			if (!signal.aborted) logger.debug("Composer prediction failed", { error: String(error) });
			return undefined;
		}
	};
	try {
		return await Promise.race([inference(), cancelled]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}
