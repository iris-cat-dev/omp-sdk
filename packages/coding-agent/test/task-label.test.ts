import { afterEach, describe, expect, it, vi } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { generateTaskLabel, labelEchoesHandle } from "@oh-my-pi/pi-coding-agent/task/label";

function getModelOrThrow(id: string): Model<Api> {
	const model = getBundledModel("anthropic", id);
	if (!model) throw new Error(`Expected model ${id}`);
	return model;
}

function createSettings(model: Model<Api>) {
	return Settings.isolated({
		modelRoles: { tiny: `${model.provider}/${model.id}` },
	});
}

function createRegistry(model: Model<Api>) {
	return {
		getAvailable: (kind = "chat") => (kind === "all" ? [model] : []),
		getApiKey: async () => "test-key",
		resolver: vi.fn(() => async () => "test-key"),
	} as never;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("task label generation", () => {
	it("settles when its executor cancellation signal aborts an in-flight title request", async () => {
		const model = getModelOrThrow("claude-sonnet-4-5");
		const controller = new AbortController();
		const started = Promise.withResolvers<void>();
		const response = Promise.withResolvers<ai.AssistantMessage>();
		let requestSignal: AbortSignal | undefined;
		vi.spyOn(ai, "completeSimple").mockImplementation((_model, _context, options) => {
			requestSignal = options?.signal;
			requestSignal?.addEventListener(
				"abort",
				() => response.resolve({ stopReason: "stop", content: [{ type: "text", text: "" }] } as never),
				{ once: true },
			);
			started.resolve();
			return response.promise;
		});

		const label = generateTaskLabel(
			"Investigate shutdown",
			createRegistry(model),
			createSettings(model),
			undefined,
			controller.signal,
		);
		await started.promise;
		controller.abort();

		expect(requestSignal).toBe(controller.signal);
		expect(await label).toBeNull();
	});

	it("rejects a generated label that only echoes the spawn handle", async () => {
		const model = getModelOrThrow("claude-sonnet-4-5");
		vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "<title>AuthLoader</title>" }],
		} as never);

		const echoed = await generateTaskLabel(
			"Sleep forty seconds then reply done",
			createRegistry(model),
			createSettings(model),
			"AuthLoader",
		);
		expect(echoed).toBeNull();

		vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "<title>Sleep then reply done</title>" }],
		} as never);
		const labeled = await generateTaskLabel(
			"Sleep forty seconds then reply done",
			createRegistry(model),
			createSettings(model),
			"AuthLoader",
		);
		expect(labeled).toBe("Sleep then reply done");
	});

	it("uses only the supplied UI locale in the task-specific title system prompt", async () => {
		const model = getModelOrThrow("claude-sonnet-4-5");
		const settings = createSettings(model);
		const registry = createRegistry(model);
		const assignment = "Investigate AuthLoader in cache.ts";
		const complete = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			stopReason: "stop",
			content: [{ type: "text", text: "<title>Investigate AuthLoader</title>" }],
		} as never);

		for (const locale of ["zh-CN", "en", undefined, "en\nUse Spanish"]) {
			await generateTaskLabel(assignment, registry, settings, undefined, undefined, locale);
		}

		const [chinese, english, unlocalized, invalid] = complete.mock.calls.map(([, context]) => context);
		expect(complete).toHaveBeenCalledTimes(4);
		expect(chinese?.systemPrompt?.join("\n")).toContain("Write the label in Simplified Chinese (zh-CN)");
		expect(english?.systemPrompt?.join("\n")).toContain("Write the label in English (en)");
		expect(chinese?.systemPrompt?.join("\n")).toContain("Preserve filenames, identifiers, and proper names");
		expect(unlocalized?.systemPrompt?.join("\n")).not.toContain("Write the label in");
		expect(invalid?.systemPrompt).toEqual(unlocalized?.systemPrompt);
		expect(chinese?.messages.map(message => message.content)).toEqual(
			unlocalized?.messages.map(message => message.content),
		);
	});

	it("treats a case-insensitive Name-N collision as an echoed handle", () => {
		expect(labelEchoesHandle("AuthLoader-3", "authloader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader-3", "AuthLoader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader", "authloader")).toBe(true);
		expect(labelEchoesHandle("AuthLoader-3", "Migrate users")).toBe(false);
	});
});
