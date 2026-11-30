import { describe, expect, it } from "bun:test";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";

interface CapturedRequestBody {
	model: string;
	request: {
		generationConfig?: {
			thinkingConfig?: { includeThoughts?: boolean; thinkingBudget?: number };
		};
	};
}

const model = buildModel({
	id: "gemini-3.5-flash",
	name: "Gemini 3.5 Flash",
	api: "google-gemini-cli",
	provider: "google-gemini-cli",
	baseUrl: "https://gemini-cli.test",
	reasoning: true,
	thinking: {
		mode: "budget",
		efforts: [Effort.Low, Effort.Medium, Effort.High],
		effortBudgets: { [Effort.Low]: 1000, [Effort.Medium]: 4000, [Effort.High]: 10000 },
		effortRouting: {
			off: "gemini-3.5-flash-extra-low",
			[Effort.Low]: "gemini-3.5-flash-extra-low",
			[Effort.Medium]: "gemini-3.5-flash-low",
			[Effort.High]: "gemini-3-flash-agent",
		},
		suppressWhenOff: true,
	},
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_048_576,
	maxTokens: 65_536,
});

async function captureRequest(reasoning: Effort | undefined, forceReasoningOff?: boolean) {
	let requestBody: CapturedRequestBody | undefined;
	const fetch: FetchImpl = async (_input, init) => {
		requestBody = JSON.parse(String(init?.body)) as CapturedRequestBody;
		return new Response(
			'data: {"response":{"candidates":[{"content":{"parts":[{"text":"Done."}]},"finishReason":"STOP"}]}}\n\n',
			{
				headers: { "Content-Type": "text/event-stream" },
			},
		);
	};
	const result = await streamSimple(
		model,
		{ messages: [{ role: "user", content: "hello", timestamp: 1 }] },
		{ apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }), reasoning, forceReasoningOff, fetch },
	).result();
	if (!requestBody) throw new Error("Gemini CLI did not issue a request");
	expect(result.stopReason).toBe("stop");
	return { body: requestBody, attributedModel: result.model };
}

describe("Gemini CLI effort-tier variant routing", () => {
	it.each([
		[Effort.High, "gemini-3-flash-agent", 10000],
		[Effort.Medium, "gemini-3.5-flash-low", 4000],
	] as const)("sends %s to its wire id and budget but reports the logical id", async (effort, wireId, budget) => {
		const request = await captureRequest(effort);
		expect(request.body.model).toBe(wireId);
		expect(request.body.request.generationConfig?.thinkingConfig).toEqual({
			includeThoughts: true,
			thinkingBudget: budget,
		});
		expect(request.attributedModel).toBe(model.id);
	});

	it.each([
		["no effort requested", undefined, false],
		["external reasoning overrides effort", Effort.High, true],
	] as const)("explicitly suppresses the wire SKU's reasoning when %s", async (_label, effort, forceReasoningOff) => {
		const request = await captureRequest(effort, forceReasoningOff);
		expect(request.body.model).toBe("gemini-3.5-flash-extra-low");
		expect(request.body.request.generationConfig?.thinkingConfig).toEqual({
			includeThoughts: false,
			thinkingBudget: 0,
		});
	});
});
