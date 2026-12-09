import type { Model } from "@oh-my-pi/pi-catalog/types";
import {
	applyCodexResidencyHeader,
	CODEX_BASE_URL,
	getCodexAccountId,
	OPENAI_HEADER_VALUES,
	OPENAI_HEADERS,
} from "@oh-my-pi/pi-catalog/wire/codex";
import { getCodexClientVersion } from "@oh-my-pi/pi-catalog/wire/codex-version";
import { isRecord, USER_AGENT } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import {
	resolveCodexAccountIdentity,
	scopeCodexSessionId,
} from "../providers/openai-codex/account-identity";
import { withProxyAccount } from "../utils/proxy";
import { transportFetch } from "../utils/transport-fetch";
import { decodeImageResponse, modelHeaders, parseImageApiResponse, resolveOpenAIImageSize, toDataUrl } from "./shared";
import type { ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

export async function generateCodexImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	const { signal, sessionId } = options;
	signal?.throwIfAborted();
	const fetchImpl = transportFetch(model, options.fetch);
	const baseUrl = (model.baseUrl || CODEX_BASE_URL).replace(/\/+$/, "");
	const size = resolveOpenAIImageSize(request.aspectRatio, request.imageSize);
	const count = request.count ?? 1;
	const images = request.inputImages?.length
		? request.inputImages.map(image => ({ image_url: toDataUrl(image) }))
		: undefined;
	const url = `${baseUrl}/codex/images/${images ? "edits" : "generations"}`;
	const body = JSON.stringify({
		model: model.requestModelId ?? model.id,
		prompt: request.prompt,
		...(size ? { size } : {}),
		...(count > 1 ? { n: count } : {}),
		...(images ? { images } : {}),
	});
	const value = await withAuth(
		options.apiKey,
		async key => {
			const headers = new Headers(await modelHeaders(model, signal));
			headers.delete("x-api-key");
			headers.delete(OPENAI_HEADERS.BETA);
			headers.delete(OPENAI_HEADERS.RESPONSES_LITE);
			headers.delete(OPENAI_HEADERS.ROUTING_HINT);
			headers.set("Authorization", `Bearer ${key}`);
			headers.set("Content-Type", "application/json");
			headers.set("Accept", "application/json");
			headers.set("User-Agent", USER_AGENT);
			headers.set(OPENAI_HEADERS.ORIGINATOR, OPENAI_HEADER_VALUES.ORIGINATOR_CODEX);
			headers.set(OPENAI_HEADERS.VERSION, getCodexClientVersion());
			const accountId = getCodexAccountId(key);
			const accountIdentity = resolveCodexAccountIdentity({ accountId, apiKey: key });
			if (sessionId) {
				headers.set(OPENAI_HEADERS.SESSION_ID, scopeCodexSessionId(sessionId, accountIdentity.namespace));
			}
			if (accountId) headers.set(OPENAI_HEADERS.ACCOUNT_ID, accountId);
			applyCodexResidencyHeader(headers, key);
			const response = await withProxyAccount(model.provider, accountIdentity.accountKey, () =>
				fetchImpl(url, { method: "POST", headers, body, signal }),
			);
			return parseImageApiResponse(model, response);
		},
		{ signal },
	);
	const result: ImageGenerationResult = await decodeImageResponse(value, fetchImpl, signal);
	if (isRecord(value) && typeof value.model === "string" && value.model.length > 0) result.model = value.model;
	return result;
}
