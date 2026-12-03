import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { CURSOR_DEFAULT_BASE_URL } from "@oh-my-pi/pi-catalog/wire/cursor";
import { untilAborted } from "@oh-my-pi/pi-utils";
import { NO_AUTH_SENTINEL, withAuth } from "../auth-retry";
import * as AIError from "../error";
import { streamCursor } from "../providers/cursor";
import { CursorImageTurn } from "../providers/cursor/image-turn";
import { emptyUsage, ImageApiError } from "./shared";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

// This is an AgentService chat compatibility route, not the model used to generate pixels.
const CURSOR_IMAGE_CARRIER_ID = "cursor-grok-4.6";
const CURSOR_IMAGE_WIRE_MODEL_ID = "grok-4.6";
const CURSOR_IMAGE_TIMEOUT_MS = 180_000;
const CURSOR_IMAGE_AUTH_REQUIRED = "Sign in to Cursor to generate managed images";

/** Generate or edit one image through Cursor's native image tool in an isolated agent turn. */
export async function generateCursorImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	options.signal?.throwIfAborted();
	const baseUrl = URL.canParse(model.baseUrl) ? new URL(model.baseUrl) : undefined;
	if (
		model.provider !== "cursor" ||
		baseUrl?.origin !== CURSOR_DEFAULT_BASE_URL ||
		baseUrl.username ||
		baseUrl.password
	) {
		throw new AIError.ValidationError(
			`Cursor managed images require the official ${CURSOR_DEFAULT_BASE_URL} endpoint`,
		);
	}
	const imageTurn = new CursorImageTurn(request);
	const deadline = AbortSignal.timeout(CURSOR_IMAGE_TIMEOUT_MS);
	const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
	try {
		return await untilAborted(signal, () =>
			withAuth(
				options.apiKey,
				async apiKey => {
					if (!apiKey || apiKey === NO_AUTH_SENTINEL) {
						throw new AIError.MissingApiKeyError("cursor", CURSOR_IMAGE_AUTH_REQUIRED);
					}
					signal.throwIfAborted();
					const carrier = getBundledModel<"cursor-agent">("cursor", CURSOR_IMAGE_CARRIER_ID);
					if (carrier?.api !== "cursor-agent") {
						throw new AIError.ConfigurationError(
							"The Cursor managed image agent route is missing from the local catalog",
						);
					}
					const turn = await streamCursor(
						carrier,
						{ messages: [{ role: "user", content: imageTurn.prompt, timestamp: Date.now() }] },
						{
							apiKey,
							fetch: options.fetch,
							signal,
							transport: "http1",
							imageTurn,
							wireModelId: CURSOR_IMAGE_WIRE_MODEL_ID,
						},
					).result();
					signal.throwIfAborted();
					if (imageTurn.error) throw imageTurn.error;
					if (turn.stopReason === "error" || turn.stopReason === "aborted") {
						const status = turn.errorStatus;
						if (status === 401) {
							throw new ImageApiError("Cursor sign-in expired; sign in again to generate images", status);
						}
						if (status === 403) {
							throw new ImageApiError(
								"Cursor denied native image generation; check access for this Cursor account",
								status,
							);
						}
						// Delivery is uncertain on transport failure. Do not classify it as eligible for image fallback.
						throw new AIError.ProviderResponseError("The Cursor image request did not complete", {
							provider: "cursor",
						});
					}
					if (!imageTurn.image) {
						throw new AIError.ProviderResponseError("Cursor did not complete a native image generation call", {
							provider: "cursor",
						});
					}
					return { images: [imageTurn.image], usage: emptyUsage() };
				},
				// Do not replay this turn or rotate to another account on any failure.
				{ signal, isAuthError: () => false, missingKeyMessage: CURSOR_IMAGE_AUTH_REQUIRED },
			),
		);
	} catch (error) {
		options.signal?.throwIfAborted();
		if (deadline.aborted) {
			throw new AIError.ProviderResponseError("The Cursor image request timed out", { provider: "cursor" });
		}
		throw error;
	}
}
