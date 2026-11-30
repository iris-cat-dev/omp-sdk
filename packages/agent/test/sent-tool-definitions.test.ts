import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AssistantMessage, Context, Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { Agent } from "../src/agent";
import type { AgentTool } from "../src/types";

function agentTool(name: string): AgentTool {
	return {
		name,
		label: name,
		description: `${name} tool`,
		parameters: type({ arg: type("string") }) as unknown as AgentTool["parameters"],
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
	};
}

function reply(requestControls?: AssistantMessage["requestControls"]): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "mock",
		provider: "mock",
		model: "mock",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
		...(requestControls && { requestControls }),
	};
}

function complete(message: AssistantMessage): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
	return stream;
}

describe("Agent — inactive tool definitions", () => {
	let previousDialect: string | undefined;
	beforeEach(() => {
		previousDialect = process.env.PI_DIALECT;
		delete process.env.PI_DIALECT;
	});
	afterEach(() => {
		if (previousDialect === undefined) delete process.env.PI_DIALECT;
		else process.env.PI_DIALECT = previousDialect;
	});

	it("re-supplies a withdrawn tool the latest request declared, as the main loop last sent it", async () => {
		const contexts: Context[] = [];
		const transformed: Context[] = [];
		const responses = [
			reply({
				messageIndex: 1,
				tools: { declared: ["read", "grep"], deferred: [], active: ["read", "grep"] },
			}),
			reply({ messageIndex: 3, tools: { declared: ["read", "grep"], deferred: [], active: ["read"] } }),
		];
		const agent = new Agent({
			initialState: {
				model: createMockModel({ responses: [] }),
				systemPrompt: ["system"],
				tools: [agentTool("read"), agentTool("grep")],
			},
			transformProviderContext: context => {
				transformed.push(context);
				return context;
			},
			streamFn: (_model, context) => {
				contexts.push(context);
				return complete(responses[contexts.length - 1] ?? reply());
			},
		});

		await agent.prompt("first");
		agent.setTools([agentTool("read")]);
		await agent.prompt("second");

		const sentGrep = contexts[0]?.tools?.find(tool => tool.name === "grep");
		if (!sentGrep) throw new Error("expected grep in the first request");
		expect(contexts[0]?.inactiveTools).toBeUndefined();
		expect(contexts[1]?.tools?.map(tool => tool.name)).toEqual(["read"]);
		expect(contexts[1]?.inactiveTools).toEqual([sentGrep]);
		expect(transformed[1]?.inactiveTools).toEqual([sentGrep]);

		const messages = agent.state.messages.filter(
			(message): message is Message =>
				message.role === "user" || message.role === "assistant" || message.role === "toolResult",
		);
		const side = await agent.buildSideRequestContext(messages);
		expect(side.inactiveTools).toEqual([sentGrep]);
		expect(transformed[2]?.inactiveTools).toEqual([sentGrep]);
	});

	it("normalizes standby tools before the first request so activation preserves their definition", async () => {
		const contexts: Context[] = [];
		const read = agentTool("read");
		const goal = agentTool("goal");
		const declared = { declared: ["read", "goal"], deferred: ["goal"], active: ["read"] };
		const agent = new Agent({
			initialState: {
				model: createMockModel({ responses: [] }),
				systemPrompt: ["system"],
				tools: [read],
			},
			intentTracing: true,
			streamFn: (_model, context) => {
				contexts.push(context);
				return complete(reply({ messageIndex: context.messages.length, tools: declared }));
			},
		});
		agent.setStandbyTools([goal]);

		await agent.prompt("first");
		await agent.prompt("still waiting");
		agent.setTools([read, goal]);
		agent.setStandbyTools([]);
		await agent.prompt("activate");

		const standby = contexts[0]?.inactiveTools?.[0];
		if (!standby) throw new Error("expected goal in the first request's inactive tools");
		expect(standby.name).toBe("goal");
		expect(contexts[0]?.tools?.map(tool => tool.name)).toEqual(["read"]);
		expect(contexts[1]?.inactiveTools).toEqual([standby]);
		expect(contexts[2]?.tools?.find(tool => tool.name === "goal")).toEqual(standby);
		expect(contexts[2]?.inactiveTools).toBeUndefined();
	});

	it("restores only standby tools the resumed transcript already declared", async () => {
		const contexts: Context[] = [];
		const agent = new Agent({
			initialState: {
				model: createMockModel({ responses: [] }),
				systemPrompt: ["system"],
				tools: [agentTool("read")],
				messages: [
					{ role: "user", content: "earlier", timestamp: 1 },
					reply({ messageIndex: 1, tools: { declared: ["read", "goal"], deferred: ["goal"], active: ["read"] } }),
				],
			},
			streamFn: (_model, context) => {
				contexts.push(context);
				return complete(reply());
			},
		});
		agent.setStandbyTools([agentTool("goal"), agentTool("new-tool")]);

		await agent.prompt("resumed");

		expect(contexts[0]?.inactiveTools?.map(tool => tool.name)).toEqual(["goal"]);
	});
});
