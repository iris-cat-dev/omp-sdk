import { expect, it } from "bun:test";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

function gemini<TApi extends "openrouter" | "openai-completions">(api: TApi, version: string): Model<TApi> {
	return buildModel({
		id: `google/gemini-${version}`,
		name: `Gemini ${version}`,
		api,
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 65_536,
	});
}

const neon = gemini("openrouter", "4-neon");
const irc = "<irc>GfxPassAudit: build is done.</irc>";
const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function assistant(
	model: Model,
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: zeroUsage,
		stopReason,
		timestamp: 1,
	};
}

function auditMessages(model: Model): Message[] {
	return [
		{ role: "user", content: "Audit the render passes.", timestamp: 1 },
		assistant(model, [{ type: "toolCall", id: "call_1", name: "read", arguments: { path: "plan.rs" } }], "toolUse"),
		{
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [{ type: "text", text: "fn plan() {}" }],
			isError: false,
			timestamp: 2,
		},
	];
}

function responsesInput(messages: Message[]) {
	return buildResponsesInput({
		model: neon,
		context: { messages },
		strictResponsesPairing: true,
		supportsImageDetailOriginal: false,
		nativeHistory: { replay: true, filterReasoning: false },
	});
}

it("folds adjacent user and developer text without changing the cached prefix on replay", () => {
	// Gemini 4 can return MALFORMED_RESPONSE when a request ends in user text
	// immediately after a function result. Once folded, that prefix must stay
	// identical when an assistant answer and the next user turn are appended.
	const beforeAnswer: Message[] = [
		...auditMessages(neon),
		{ role: "user", content: irc, timestamp: 3 },
		{ role: "developer", content: [{ type: "text", text: "Summarize the audit." }], timestamp: 4 },
	];
	const snapshot = structuredClone(beforeAnswer);
	const prefix = responsesInput(beforeAnswer);
	const input = responsesInput([
		...beforeAnswer,
		assistant(neon, [{ type: "text", text: "Acknowledged." }], "stop"),
		{ role: "user", content: "Continue.", timestamp: 5 },
	]);

	expect(input.map(item => ("role" in item ? `message:${item.role}` : item.type))).toEqual([
		"message:user",
		"function_call",
		"function_call_output",
		"message:assistant",
		"message:user",
	]);
	expect(input[2]).toMatchObject({ output: `fn plan() {}\n${irc}\nSummarize the audit.` });
	expect(JSON.stringify(input.slice(0, prefix.length))).toBe(JSON.stringify(prefix));
	expect(beforeAnswer).toEqual(snapshot);
});

it("folds only text from a mixed-content Gemini turn and leaves its image on the user turn", () => {
	const input = responsesInput([
		...auditMessages(neon),
		{
			role: "user",
			content: [
				{ type: "text", text: "Inspect this frame." },
				{ type: "image", mimeType: "image/png", data: "ZmFrZQ==" },
				{ type: "text", text: "Check its edges too." },
			],
			timestamp: 3,
		},
	]);

	expect(input).toHaveLength(4);

	expect(input[2]).toMatchObject({ output: "fn plan() {}\nInspect this frame.\nCheck its edges too." });
	expect(input[3]).toEqual({
		role: "user",
		content: [{ type: "input_image", detail: "auto", image_url: "data:image/png;base64,ZmFrZQ==" }],
	});
});

it("leaves native Responses history on its original turn", () => {
	const native = { role: "user", content: [{ type: "input_text", text: "Native text." }] };
	const input = responsesInput([
		...auditMessages(neon),
		{
			role: "user",
			content: "Fallback text.",
			providerPayload: { type: "openaiResponsesHistory", provider: neon.provider, items: [native] },
			timestamp: 3,
		},
	]);

	expect(input[2]).toMatchObject({ output: "fn plan() {}" });
	expect(input[3]).toMatchObject(native);
});

it("folds Gemini 4 Argon text on Chat Completions but leaves Gemini 3.1 text separate", () => {
	const tool = { role: "tool", tool_call_id: "call_1", content: "fn plan() {}" } as const;
	const cases = [
		["4-argon", [{ ...tool, content: `fn plan() {}\n${irc}` }]],
		["3.1-pro", [tool, { role: "user", content: irc }]],
	] as const;

	for (const [version, expected] of cases) {
		const model = gemini("openai-completions", version);
		const input = convertMessages(
			model,
			{ messages: [...auditMessages(model), { role: "user", content: irc, timestamp: 3 }] },
			model.compat,
		);
		expect(input.slice(2)).toEqual([...expected]);
	}
});
