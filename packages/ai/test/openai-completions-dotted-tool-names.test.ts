import { describe, expect, it } from "bun:test";
import { convertMessages, streamOpenAICompletions } from "@oh-my-pi/pi-ai/providers/openai-completions";
import { isSurvivingAssistant, transformMessages } from "@oh-my-pi/pi-ai/providers/transform-messages";
import type {
	AssistantMessage,
	Context,
	Message,
	Model,
	ModelSpec,
	Tool,
	ToolChoice,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type TSchema, Type } from "@sinclair/typebox";

const modelSpec = {
	id: "local/assistant",
	name: "Local Assistant",
	api: "openai-completions",
	provider: "local-openai",
	baseUrl: "http://127.0.0.1:18080/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 16_384,
	maxTokens: 4096,
} satisfies ModelSpec<"openai-completions">;
const completionsModel = buildModel(modelSpec);

function makeTool(name: string, parameters: TSchema = Type.Object({})): Tool {
	return { name, description: `Run ${name}`, parameters };
}

function assistantToolCalls(calls: Array<{ id: string; name: string }>): AssistantMessage {
	return {
		role: "assistant",
		api: completionsModel.api,
		provider: completionsModel.provider,
		model: completionsModel.id,
		content: calls.map(call => ({ type: "toolCall", id: call.id, name: call.name, arguments: {} })),
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: 2,
	};
}

function toolResult(id: string, name: string, timestamp = 3): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: id,
		toolName: name,
		content: [{ type: "text", text: `RESULT:${name}` }],
		isError: false,
		timestamp,
	};
}

interface WirePayload {
	tools?: Array<{ function?: { name: string } }>;
	messages: Array<{
		role: string;
		tool_calls?: Array<{ id: string; type?: string; function?: { name: string; arguments?: string } }>;
	}>;
}

async function captureWirePayload(
	context: Context,
	model: Model<"openai-completions"> = completionsModel,
	toolChoice?: ToolChoice,
): Promise<WirePayload> {
	let payload: WirePayload | undefined;
	const result = await streamOpenAICompletions(model, context, {
		apiKey: "test-key",
		toolChoice,
		maxHttpAttempts: 1,
		fetch: async (_input, init) => {
			if (typeof init?.body !== "string") throw new Error("Expected a Chat Completions JSON request");
			payload = JSON.parse(init.body);
			return new Response(
				'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	if (!payload) throw new Error("Missing Chat Completions request");
	return payload;
}

const userMessage = { role: "user", content: "Check state", timestamp: 1 } as const;

function powerAndDisplayHistory(): Message[] {
	return [
		userMessage,
		assistantToolCalls([
			{ id: "tc_power", name: "power.state" },
			{ id: "tc_display", name: "display.list" },
		]),
		toolResult("tc_power", "power.state"),
		toolResult("tc_display", "display.list", 4),
	];
}

describe("Chat Completions replay of declared dotted tools", () => {
	it("replays emitted dotted names with the matching tool results", async () => {
		const wire = await captureWirePayload({
			messages: powerAndDisplayHistory(),
			tools: [makeTool("power.state"), makeTool("display.list")],
		});
		expect(wire.tools?.map(tool => tool.function?.name)).toEqual(["power.state", "display.list"]);
		expect(wire.messages.map(message => message.role)).toEqual(["user", "assistant", "tool", "tool"]);
		expect(wire.messages[1]?.tool_calls).toEqual([
			{ id: "tc_power", type: "function", function: { name: "power.state", arguments: "{}" } },
			{ id: "tc_display", type: "function", function: { name: "display.list", arguments: "{}" } },
		]);
		expect(wire.messages[2]).toMatchObject({ tool_call_id: "tc_power", content: "RESULT:power.state" });
		expect(wire.messages[3]).toMatchObject({ tool_call_id: "tc_display", content: "RESULT:display.list" });
	});

	it("does not allowlist a dotted tool whose schema is quarantined", async () => {
		const quarantined = { type: "object", properties: { mode: { type: "null", enum: ["on", "off"] } } };
		const wire = await captureWirePayload({
			messages: powerAndDisplayHistory(),
			tools: [makeTool("power.state", quarantined as unknown as TSchema), makeTool("display.list")],
		});
		expect(wire.tools?.map(tool => tool.function?.name)).toEqual(["display.list"]);
		expect(wire.messages.map(message => message.role)).toEqual(["user", "assistant", "tool"]);
		expect(wire.messages[1]?.tool_calls?.map(call => call.id)).toEqual(["tc_display"]);
		expect(wire.messages[2]).toMatchObject({ tool_call_id: "tc_display", content: "RESULT:display.list" });
	});

	it("does not allowlist a dotted tool pruned by a string-only named choice", async () => {
		const model = buildModel({ ...modelSpec, compat: { supportsToolChoice: true, supportsNamedToolChoice: false } });
		const wire = await captureWirePayload(
			{ messages: powerAndDisplayHistory(), tools: [makeTool("power.state"), makeTool("display.list")] },
			model,
			{ type: "tool", name: "display.list" },
		);
		expect(wire.tools?.map(tool => tool.function?.name)).toEqual(["display.list"]);
		expect(wire.messages[1]?.tool_calls?.map(call => call.id)).toEqual(["tc_display"]);
		expect(wire.messages[2]).toMatchObject({ tool_call_id: "tc_display" });
		expect(wire.messages).toHaveLength(3);
	});

	it("uses the configured extraBody tools when they replace the generated tools", async () => {
		const model = buildModel({ ...modelSpec, compat: { extraBody: { tools: [] } } });
		const wire = await captureWirePayload(
			{ messages: powerAndDisplayHistory(), tools: [makeTool("power.state"), makeTool("display.list")] },
			model,
		);
		expect(wire.tools).toEqual([]);
		expect(wire.messages.map(message => message.role)).toEqual(["user"]);
	});

	it("still drops undeclared, malformed, and blank-id calls and their results", () => {
		const calls = [
			{ id: "tc_power", name: "power.state" },
			{ id: "tc_undeclared", name: "other.tool" },
			{ id: "tc_malformed", name: "proc://*" },
			{ id: " ", name: "display.list" },
		];
		const context: Context = {
			tools: [makeTool("power.state"), makeTool("display.list")],
			messages: [userMessage, assistantToolCalls(calls), ...calls.map(call => toolResult(call.id, call.name))],
		};
		const wire = convertMessages(completionsModel, context, completionsModel.compat);
		expect(wire.map(message => message.role)).toEqual(["user", "assistant", "tool"]);
		expect(wire[2]).toMatchObject({ tool_call_id: "tc_power", content: "RESULT:power.state" });
	});

	it("uses the allowlist for assistant survival without relaxing default replay", () => {
		const turn = assistantToolCalls([{ id: "tc_power", name: "power.state" }]);
		const declared = new Set(["power.state"]);
		expect(isSurvivingAssistant(turn, completionsModel)).toBe(false);
		expect(isSurvivingAssistant(turn, completionsModel, declared)).toBe(true);
		const history = [userMessage, turn, toolResult("tc_power", "power.state")];
		expect(transformMessages(history, completionsModel)).toEqual([userMessage]);
		const transformed = transformMessages(
			history,
			completionsModel,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			declared,
		);
		expect(transformed.map(message => message.role)).toEqual(["user", "assistant", "toolResult"]);
	});
});
