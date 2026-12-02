import { afterEach, describe, expect, it, vi } from "bun:test";
import { unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const MOCK_API_SOURCE = "test/task-title";

afterEach(() => {
	unregisterCustomApis(MOCK_API_SOURCE);
	vi.restoreAllMocks();
});

describe("task titles", () => {
	it.each([false, true])("publishes the requested localized title at launch (batch=%s)", async batch => {
		using workdir = TempDir.createSync("@pi-task-title-");
		const authStorage = createInMemoryAuthStorage();
		const assignment = "Investigate AuthLoader in cache.ts";
		const name = "LocalizedTitle";
		const title = "排查 cache.ts 中的 AuthLoader";
		const fallbackTitle = "Investigate AuthLoader";
		const workerInputs: string[] = [];
		registerMockApi(MOCK_API_SOURCE);
		const model = createMockModel({
			handler: context => {
				const input = context.messages.at(-1);
				if (context.tools?.some(tool => tool.name === "task") && input?.role === "user") {
					const item = {
						agent: "task",
						name,
						title: context.systemPrompt?.some(block => block.includes("(zh-CN)")) ? title : fallbackTitle,
						task: assignment,
						solutionSpace: "Read-only investigation",
					};
					return {
						content: [
							{
								type: "toolCall",
								name: "task",
								arguments: batch ? { context: "Investigate the cache", tasks: [item] } : item,
							},
						],
					};
				}
				if (input?.role === "user") workerInputs.push(JSON.stringify(input.content));
				return { content: ["Investigation complete"] };
			},
		});
		authStorage.keys.setRuntime(model.provider, "test-key");
		const subagentEventBus = new EventBus();
		const modelRegistry = new ModelRegistry(authStorage, workdir.join("models.yml"));
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
		try {
			const { session } = await createAgentSession({
				cwd: workdir.path(),
				agentDir: workdir.path(),
				sessionManager: SessionManager.inMemory(workdir.path()),
				subagentEventBus,
				settings: Settings.isolated({
					modelRoles: { default: `${model.provider}/${model.id}` },
					"async.enabled": false,
					"compaction.enabled": false,
					"task.batch": batch,
					"task.structured": false,
					"todo.enabled": false,
				}),
				model,
				modelRegistry,
				authStorage,
				toolNames: ["task"],
				disableExtensionDiscovery: true,
				skills: [],
				contextFiles: [],
				promptTemplates: [],
				enableMCP: false,
				enableLsp: false,
				skipPythonPreflight: true,
			});
			try {
				const lifecycle: SubagentLifecyclePayload[] = [];
				subagentEventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => {
					lifecycle.push(data as SubagentLifecyclePayload);
				});
				await session.prompt("Delegate the investigation", { subagentTitleLocale: "zh-CN" });
				expect(lifecycle[0]).toMatchObject({ id: name, status: "started", description: title });
				expect(lifecycle.at(-1)).toMatchObject({ id: name, status: "completed", description: title });
				expect(workerInputs[0]).toContain(assignment);
				expect(workerInputs[0]).not.toContain(title);
			} finally {
				await AgentLifecycleManager.global().release(name);
				await session.dispose();
			}
		} finally {
			authStorage.close();
		}
	});
});
