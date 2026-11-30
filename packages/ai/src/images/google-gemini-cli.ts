import { transportFetch } from "../utils/transport-fetch";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { getGeminiCliHeaders } from "@oh-my-pi/pi-catalog/wire/gemini-headers";
import { readSseJson } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { errorMessage, ImageApiError, usageFromWire, validateImageInput } from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

const IMAGE_SYSTEM_INSTRUCTION =
	"You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request.";

interface GeminiCliImageCredentials {
	accessToken: string;
	projectId: string;
}

interface GeminiCliImageChunk {
	response?: {
		candidates?: Array<{
			content?: { parts?: Array<{ text?: string; inlineData?: { data?: string; mimeType?: string } }> };
		}>;
		usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
	};
}

export function parseGeminiCliImageCredentials(raw: string): GeminiCliImageCredentials | undefined {
	try {
		const parsed = JSON.parse(raw) as { token?: unknown; projectId?: unknown };
		if (typeof parsed.token === "string" && typeof parsed.projectId === "string") {
			return { accessToken: parsed.token, projectId: parsed.projectId };
		}
	} catch {
		// Report the same validation error below.
	}
	return undefined;
}

function buildRequest(request: ImageGenerationRequest, model: string, projectId: string): Record<string, unknown> {
	const parts: Array<{ text?: string; inlineData?: GeneratedImage }> = (request.inputImages ?? []).map(image => ({
		inlineData: image,
	}));
	parts.push({ text: request.prompt });
	const imageConfig =
		request.aspectRatio || request.imageSize
			? { aspectRatio: request.aspectRatio, imageSize: request.imageSize }
			: undefined;
	return {
		project: projectId,
		model,
		request: {
			contents: [{ role: "user", parts }],
			systemInstruction: { parts: [{ text: IMAGE_SYSTEM_INSTRUCTION }] },
			generationConfig: {
				responseModalities: ["IMAGE"],
				...(imageConfig ? { imageConfig } : {}),
				candidateCount: request.count ?? 1,
			},
			safetySettings: [
				{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_ONLY_HIGH" },
			],
		},
	};
}

async function parseSse(response: Response, signal?: AbortSignal): Promise<ImageGenerationResult> {
	if (!response.body) {
		throw new AIError.ProviderResponseError("Gemini CLI image response has no body", { kind: "empty-body" });
	}
	const images: GeneratedImage[] = [];
	const texts: string[] = [];
	let usage = usageFromWire(undefined);
	for await (const chunk of readSseJson<GeminiCliImageChunk>(response.body, signal)) {
		for (const candidate of chunk.response?.candidates ?? []) {
			for (const part of candidate.content?.parts ?? []) {
				if (part.text) texts.push(part.text);
				if (part.inlineData?.data && part.inlineData.mimeType) {
					images.push({ data: part.inlineData.data, mimeType: part.inlineData.mimeType });
				}
			}
		}
		const metadata = chunk.response?.usageMetadata;
		if (metadata) {
			usage = usageFromWire({
				input_tokens: metadata.promptTokenCount,
				output_tokens: metadata.candidatesTokenCount,
			});
		}
	}
	const text = texts.join(" ").trim();
	return { images, ...(text ? { text } : {}), usage };
}

export async function generateGeminiCliImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	AIError.assertProviderEnabled(model.provider);
	for (const image of request.inputImages ?? []) validateImageInput(image);
	const fetchImpl = transportFetch(model, options.fetch);
	const response = await withAuth(
		options.apiKey,
		async rawKey => {
			const credentials = parseGeminiCliImageCredentials(rawKey);
			if (!credentials) {
				throw new AIError.ValidationError("Gemini CLI image credentials must contain token and projectId");
			}
			const endpoint = model.baseUrl.replace(/\/+$/, "");
			const wireId = model.requestModelId ?? model.id;
			const result = await fetchImpl(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${credentials.accessToken}`,
					"Content-Type": "application/json",
					Accept: "text/event-stream",
					...getGeminiCliHeaders(wireId),
				},
				body: JSON.stringify(buildRequest(request, wireId, credentials.projectId)),
				signal: options.signal,
			});
			if (result.ok) return result;
			throw new ImageApiError(
				`${model.provider}/${model.id} image request failed (${result.status}): ${errorMessage(await result.text())}`,
				result.status,
				{ headers: result.headers },
			);
		},
		{ signal: options.signal },
	);
	return parseSse(response, options.signal);
}
