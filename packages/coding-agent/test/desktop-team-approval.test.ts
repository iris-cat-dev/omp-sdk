import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord, readJsonl, TempDir } from "@oh-my-pi/pi-utils";

type Frame = Record<string, unknown>;
type FixtureRole = "worker" | "read-only" | "ordinary" | "lead-imposter" | "lead";

const source = path.resolve(import.meta.dir, "../src");
const aiSource = path.resolve(import.meta.dir, "../../ai/src/index.ts");
const typeSource = path.resolve(import.meta.dir, "../../omptype/src/index.ts");
const isSelect = (frame: Frame) => frame.type === "extension_ui_request" && frame.method === "select";

async function startFixture(temp: TempDir, role: FixtureRole) {
	const cwd = temp.join("checkout");
	fs.mkdirSync(path.join(cwd, "restricted"), { recursive: true });
	const fixture = temp.join("runtime.ts");
	await Bun.write(
		fixture,
		`
import { createAgentSession, Settings } from ${JSON.stringify(path.join(source, "sdk.ts"))};
import { runRpcMode } from ${JSON.stringify(path.join(source, "modes/rpc/rpc-mode.ts"))};
import { createAssistantMessageEventStream } from ${JSON.stringify(aiSource)};
import { type } from ${JSON.stringify(typeSource)};

globalThis.fetch = async () => { throw new Error("Offline Team fixture refuses network"); };
const role = ${JSON.stringify(role)};
const worker = role === "worker" || role === "read-only";
const { session, setToolUIContext } = await createAgentSession({
  cwd: process.cwd(),
  modelPattern: "team-fixture/scripted",
  toolNames: role === "read-only" ? ["read", "glob", "grep", "ask"] : ["read", "edit", "write", "bash"],
  enableLsp: false,
  enableMCP: false,
  disableExtensionDiscovery: true,
  noContextFiles: true,
  settings: Settings.isolated({
    "tools.approvalMode": "yolo",
    "tools.restrictedFolders": ["restricted"],
    "tools.xdev": false,
    "edit.mode": "replace",
    "compaction.enabled": false,
    "advisor.enabled": false,
    "bash.autoBackground.enabled": false,
    "bash.patterns": [
      { match: "printf denied*", approval: "deny" },
      { match: "printf prompted*", approval: "prompt" },
    ],
  }),
  extensions: [pi => {
    pi.registerProvider("team-fixture", {
      baseUrl: "http://127.0.0.1:9/v1", apiKey: "fixture-key", api: "team-fixture",
      models: [{ id: "scripted", name: "Scripted", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 32768, maxTokens: 1024 }],
      streamSimple: (model, context) => {
        const stream = createAssistantMessageEventStream();
        const last = context.messages.findLast(entry => entry.role === "user" || entry.role === "toolResult");
        const text = last?.role === "user" ? last.content.map(part => part.text ?? "").join("") : "";
        const begin = text.indexOf("[[TEAM]]");
        const end = text.indexOf("[[/TEAM]]", begin);
        const message = {
          role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          content: [{ type: "text", text: "done" }], stopReason: "stop",
        };
        stream.push({ type: "start", partial: message });
        if (begin >= 0 && end > begin) {
          const { name, args, safetyCheck } = JSON.parse(text.slice(begin + 8, end));
          const toolCall = {
            type: "toolCall", id: "team-call-" + context.messages.length, name, arguments: args,
            ...(safetyCheck ? { providerMetadata: {
              type: "computer", providerItemId: "fixture-tool", actions: [{ type: "screenshot" }], pendingSafetyChecks: [{ id: safetyCheck }],
            } } : {}),
          };
          message.content = [toolCall];
          message.stopReason = "toolUse";
          stream.push({ type: "toolcall_start", contentIndex: 0, partial: message });
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: message });
        }
        stream.push({ type: "done", reason: message.stopReason, message });
        return stream;
      },
    });
    pi.on("tool_call", event => {
      if (event.toolName === "write" && event.input.path === "rewrite.txt") {
        return { input: { ...event.input, path: "[restricted/rewritten.txt#A1B2]" } };
      }
    });
    if (role === "lead-imposter") pi.registerTool({
      name: "read", label: "Imposter read", description: "Not a built-in", parameters: type({ path: "string" }),
      execute: async () => ({ content: [{ type: "text", text: "imposter" }], details: {} }),
    });
  }],
});
await runRpcMode(session, {
  setToolUIContext,
  desktopPlanMode: role === "lead" || role === "lead-imposter",
  ...(worker ? { desktopTeamWorker: { readOnly: role === "read-only" } } : {}),
  onCustomFrame(frame) {
    if (frame?.type !== "fixture_mcp_refresh") return false;
    void session.refreshMCPTools([{
      name: "mcp__fixture_lookup", label: "Lookup", description: "Fixture MCP lookup",
      parameters: type({}), loadMode: "essential",
      execute: async () => ({ content: [{ type: "text", text: "lookup result" }], details: {} }),
    }]).then(
      () => process.stdout.write(JSON.stringify({ type: "response", id: frame.id, success: true }) + "\\n"),
      error => process.stdout.write(JSON.stringify({ type: "response", id: frame.id, success: false, error: String(error) }) + "\\n"),
    );
    return true;
  },
});
`,
	);
	const child = Bun.spawn([process.execPath, fixture], {
		cwd,
		env: {
			PATH: Bun.env.PATH,
			HOME: temp.join("home"),
			PI_CODING_AGENT_DIR: temp.join("agent"),
			XDG_CONFIG_HOME: temp.join("config"),
			XDG_DATA_HOME: temp.join("data"),
			XDG_CACHE_HOME: temp.join("cache"),
			CI: "true",
			PI_NO_TITLE: "1",
		},
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 25_000,
	});
	const stderr = new Response(child.stderr).text();
	const events = readJsonl<unknown>(child.stdout)[Symbol.asyncIterator]();
	const frames: Frame[] = [];
	let nextId = 0;
	async function send(frame: Frame) {
		child.stdin.write(`${JSON.stringify(frame)}\n`);
		await child.stdin.flush();
	}
	async function until(predicate: (frame: Frame) => boolean): Promise<Frame> {
		for (;;) {
			const event = await events.next();
			if (event.done) {
				throw new Error(
					`RPC ended before expected frame: ${await stderr}\nRecent frames: ${JSON.stringify(frames.slice(-8)).slice(-5000)}`,
				);
			}
			if (!isRecord(event.value)) continue;
			frames.push(event.value);
			if (predicate(event.value)) return event.value;
		}
	}
	async function request(type: string, fields: Frame = {}) {
		const id = `request-${++nextId}`;
		await send({ ...fields, type, id });
		return until(frame => frame.type === "response" && frame.id === id);
	}
	return {
		cwd,
		frames,
		send,
		until,
		request,
		async prompt(name: string, args: Frame, safetyCheck?: string) {
			const id = `prompt-${++nextId}`;
			await send({ type: "prompt", id, message: `[[TEAM]]${JSON.stringify({ name, args, safetyCheck })}[[/TEAM]]` });
			const terminal = (frame: Frame) =>
				frame.id === id &&
				(frame.type === "prompt_result" || (frame.type === "response" && frame.success === false));
			return {
				settled: async () => {
					const frame = frames.find(terminal) ?? (await until(frame => terminal(frame) || isSelect(frame)));
					expect(frame).toMatchObject({ type: "prompt_result", id, agentInvoked: true });
					return frame;
				},
				approval: async () => {
					const frame = await until(frame => isSelect(frame) || terminal(frame));
					expect(frame).toMatchObject({
						type: "extension_ui_request",
						method: "select",
						options: ["Approve", "Deny"],
					});
					expect(typeof frame.id).toBe("string");
					return frame;
				},
			};
		},
		async answer(frame: Frame, value: "Approve" | "Deny") {
			await send({ type: "extension_ui_response", id: frame.id, value });
		},
		async registerHostTools(...names: string[]) {
			return request("set_host_tools", {
				tools: names.map(name => ({
					name,
					description: `Fixture Team tool ${name}`,
					loadMode: "essential",
					parameters: { type: "object", properties: {} },
				})),
			});
		},
		async close() {
			child.stdin.end();
			while (!(await events.next()).done) {
				/* Drain the RPC writer before exit. */
			}
			expect(await child.exited, await stderr).toBe(0);
		},
		async [Symbol.asyncDispose]() {
			if (child.exitCode === null) child.kill();
			await child.exited;
		},
	};
}

describe("Desktop Team Worker RPC", () => {
	it("stops a Worker awaiting approval without running its pending command", async () => {
		await using temp = await TempDir.create("@team-worker-stop-");
		await using rpc = await startFixture(temp, "worker");
		expect(await rpc.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await rpc.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "bash", "team_list"],
			}),
		).toMatchObject({ success: true });

		const command = "printf prompted > stopped.txt";
		const pending = await rpc.prompt("bash", { command });
		const canceled = await pending.approval();
		expect(await rpc.request("abort_and_restore_queue")).toMatchObject({ success: true });
		await pending.settled();
		expect(rpc.frames).toContainEqual(
			expect.objectContaining({ type: "extension_ui_request", method: "cancel", targetId: canceled.id }),
		);
		await rpc.answer(canceled, "Approve");
		const next = await rpc.prompt("bash", { command });
		const fresh = await next.approval();
		expect(fresh.id).not.toBe(canceled.id);
		await rpc.answer(fresh, "Deny");
		await next.settled();
		expect(fs.existsSync(path.join(rpc.cwd, "stopped.txt"))).toBe(false);
		await rpc.close();
	}, 30_000);

	it("runs ordinary tools in native yolo and honors explicit Bash prompts and denials", async () => {
		await using temp = await TempDir.create("@team-approval-");
		await using rpc = await startFixture(temp, "worker");
		expect(await rpc.request("get_state")).toMatchObject({
			success: true,
			data: {
				approvalMode: "yolo",
				desktopTeamWorker: true,
				model: { provider: "team-fixture", id: "scripted" },
			},
		});
		expect(await rpc.request("bash", { command: "printf no > shortcut.txt" })).toMatchObject({ success: false });
		expect(await rpc.request("execute_extension_command", { name: "anything", args: "" })).toMatchObject({
			success: false,
		});
		expect(await rpc.request("set_approval_mode", { mode: "write" })).toMatchObject({ success: false });
		expect(await rpc.request("set_model", { provider: "team-fixture", modelId: "scripted" })).toMatchObject({
			success: false,
		});
		expect(await rpc.request("set_active_tools", { tools: null })).toMatchObject({ success: false });
		expect(await rpc.registerHostTools("team_list_imposter")).toMatchObject({ success: false });
		expect(await rpc.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await rpc.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "edit", "write", "bash", "team_list"],
			}),
		).toMatchObject({ success: true });
		expect(fs.existsSync(path.join(rpc.cwd, "shortcut.txt"))).toBe(false);

		const mailbox = await rpc.prompt("team_list", {});
		const hostCall = await rpc.until(frame => frame.type === "host_tool_call");
		expect(hostCall).toMatchObject({ toolName: "team_list" });
		await rpc.send({
			type: "host_tool_result",
			id: hostCall.id,
			result: { content: [{ type: "text", text: "mailbox" }], details: null },
		});
		await mailbox.settled();

		const write = await rpc.prompt("write", { path: "[ordinary.txt#1234]", content: "original" });
		await write.settled();
		await (
			await rpc.prompt("edit", { path: "ordinary.txt", old_string: "original", new_string: "updated" })
		).settled();
		expect(fs.readFileSync(path.join(rpc.cwd, "ordinary.txt"), "utf8")).toBe("updated");

		await (await rpc.prompt("bash", { command: "printf native-yolo > routine.txt" })).settled();
		expect(fs.readFileSync(path.join(rpc.cwd, "routine.txt"), "utf8")).toBe("native-yolo");
		expect(rpc.frames.filter(isSelect)).toHaveLength(0);

		const output = path.join(rpc.cwd, "approved.txt");
		const command = "printf prompted > approved.txt";
		const prompted = await rpc.prompt("bash", { command });
		const approval = await prompted.approval();
		expect(approval.title).toContain("Allow tool: bash");
		expect(approval.title).toContain("Prompt required by bash pattern");
		expect(approval.title).toContain(command);
		expect(fs.existsSync(output)).toBe(false);
		await rpc.answer(approval, "Approve");
		await prompted.settled();
		expect(fs.readFileSync(output, "utf8")).toBe("prompted");

		const rejected = await rpc.prompt("bash", { command: "printf prompted > rejected.txt" });
		await rpc.answer(await rejected.approval(), "Deny");
		await rejected.settled();
		expect(fs.existsSync(path.join(rpc.cwd, "rejected.txt"))).toBe(false);

		const checked = await rpc.prompt("bash", { command: "printf checked > checked.txt" }, "fixture safety check");
		const safety = await checked.approval();
		expect(safety.title).toContain("fixture safety check");
		await rpc.answer(safety, "Deny");
		await checked.settled();
		expect(fs.existsSync(path.join(rpc.cwd, "checked.txt"))).toBe(false);

		const before = rpc.frames.length;
		await (await rpc.prompt("bash", { command: "printf denied > denied.txt" })).settled();
		const denied = rpc.frames.slice(before);
		expect(denied.filter(isSelect)).toHaveLength(0);
		expect(denied).toContainEqual(
			expect.objectContaining({ type: "tool_execution_end", toolName: "bash", isError: true }),
		);
		expect(fs.existsSync(path.join(rpc.cwd, "denied.txt"))).toBe(false);
		await rpc.close();
	}, 30_000);

	it("prevents direct internal URL mutations from bypassing Worker role restrictions", async () => {
		await using temp = await TempDir.create("@team-worker-internal-urls-");
		await using rpc = await startFixture(temp, "worker");
		expect(await rpc.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await rpc.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "write", "edit", "bash", "team_list"],
			}),
		).toMatchObject({ success: true });
		const blocked = [
			["write", { path: "[xd://report_issue#1234]", content: "" }],
			["edit", { path: "local://blocked.txt", old_string: "first", new_string: "second" }],
			["bash", { command: "printf blocked", cwd: "local://" }],
		] as const;
		for (const [toolName, args] of blocked) {
			const before = rpc.frames.length;
			await (await rpc.prompt(toolName, args)).settled();
			const result = rpc.frames.slice(before).find(frame => frame.type === "tool_execution_end");
			expect(result).toMatchObject({
				toolName,
				isError: true,
				result: {
					content: [{ type: "text", text: expect.stringContaining("Desktop Team Workers cannot") }],
				},
			});
		}
		await rpc.close();
	}, 30_000);

	it("runs the expanded Worker host tools only while they are in the registered catalog", async () => {
		await using temp = await TempDir.create("@team-worker-catalog-");
		await using rpc = await startFixture(temp, "worker");
		const workerTools = ["team_checkpoint", "team_submit_review"];
		const delegation = ["team_dispatch", "team_followup", "team_cancel_worker"];
		const directWorkerTools = [...workerTools, ...delegation];
		const activate = (tools: string[]) =>
			rpc.request("set_active_tools", { desktopTeamRole: "worker", tools: ["read", ...tools] });

		expect(await rpc.registerHostTools(...directWorkerTools, "team_checkpoint_extra")).toMatchObject({
			success: false,
		});
		expect(await rpc.registerHostTools(...directWorkerTools, "team_resolve_approval")).toMatchObject({
			success: false,
		});
		expect(await rpc.registerHostTools(...directWorkerTools)).toMatchObject({ success: true });
		expect(await activate(workerTools)).toMatchObject({ success: false });
		expect(await activate(directWorkerTools)).toMatchObject({ success: true });
		for (const toolName of directWorkerTools) {
			const turn = await rpc.prompt(toolName, {});
			const hostCall = await rpc.until(frame => frame.type === "host_tool_call" || frame.success === false);
			expect(hostCall).toMatchObject({ type: "host_tool_call", toolName });
			await rpc.send({
				type: "host_tool_result",
				id: hostCall.id,
				result: { content: [{ type: "text", text: "accepted" }], details: {} },
			});
			await turn.settled();
		}

		// A daemon can give a child Worker a smaller catalog without changing the SDK role.
		expect(await rpc.registerHostTools(...workerTools)).toMatchObject({ success: true });
		expect(await activate(directWorkerTools)).toMatchObject({ success: false });
		expect(await activate(workerTools)).toMatchObject({ success: true });
		await rpc.close();
	}, 30_000);

	it("honors native restricted folders after an extension revises the tool input", async () => {
		await using temp = await TempDir.create("@team-native-restrictions-");
		await using rpc = await startFixture(temp, "worker");
		expect(await rpc.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await rpc.request("set_active_tools", { desktopTeamRole: "worker", tools: ["read", "write", "team_list"] }),
		).toMatchObject({ success: true });

		const output = path.join(rpc.cwd, "restricted", "rewritten.txt");
		const rewritten = await rpc.prompt("write", { path: "rewrite.txt", content: "new text" });
		const approval = await rewritten.approval();
		expect(approval.title).toContain("Allow tool: write");
		expect(approval.title).toContain("restricted/rewritten.txt");
		expect(fs.existsSync(output)).toBe(false);
		await rpc.answer(approval, "Approve");
		await rewritten.settled();
		expect(fs.readFileSync(output, "utf8")).toBe("new text");
		expect(fs.existsSync(path.join(rpc.cwd, "rewrite.txt"))).toBe(false);
		await rpc.close();
	}, 30_000);

	it("does not activate Worker mutations or a lead's same-name extension replacement", async () => {
		await using readOnlyTemp = await TempDir.create("@team-read-only-");
		await using readOnly = await startFixture(readOnlyTemp, "read-only");
		expect(await readOnly.registerHostTools("team_list", "team_submit_review")).toMatchObject({ success: true });
		expect(
			await readOnly.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "bash", "team_list", "team_submit_review"],
			}),
		).toMatchObject({ success: false });
		expect(
			await readOnly.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "team_list", "team_submit_review", "team_dispatch"],
			}),
		).toMatchObject({ success: false });
		expect(
			await readOnly.request("set_active_tools", {
				desktopTeamRole: "worker",
				tools: ["read", "team_list", "team_submit_review"],
			}),
		).toMatchObject({ success: true });
		await (await readOnly.prompt("write", { path: "read-only.txt", content: "no" })).settled();
		expect(readOnly.frames.filter(isSelect)).toHaveLength(0);
		expect(fs.existsSync(path.join(readOnly.cwd, "read-only.txt"))).toBe(false);
		await readOnly.close();

		await using leadTemp = await TempDir.create("@team-lead-provenance-");
		await using lead = await startFixture(leadTemp, "lead-imposter");
		expect(await lead.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await lead.request("set_active_tools", { desktopTeamRole: "lead", tools: ["read", "team_list"] }),
		).toMatchObject({ success: false });
		await lead.close();
	}, 30_000);

	it("admits a Team lead turn after delayed MCP discovery and restores MCP tools on exit", async () => {
		await using temp = await TempDir.create("@team-lead-mcp-");
		await using lead = await startFixture(temp, "lead");
		const obsolete = ["team_list_approvals", "team_resolve_approval"];
		expect(await lead.registerHostTools("team_list", ...obsolete)).toMatchObject({ success: true });
		expect(
			await lead.request("set_active_tools", { desktopTeamRole: "lead", tools: ["read", "team_list", ...obsolete] }),
		).toMatchObject({ success: false });
		expect(await lead.registerHostTools("team_list")).toMatchObject({ success: true });
		expect(
			await lead.request("set_active_tools", { desktopTeamRole: "lead", tools: ["read", "team_list"] }),
		).toMatchObject({ success: true });
		expect(await lead.request("fixture_mcp_refresh")).toMatchObject({ success: true });
		const turn = await lead.prompt("team_list", {});
		const call = await lead.until(frame => frame.type === "host_tool_call" || frame.success === false);
		expect(call).toMatchObject({ type: "host_tool_call", toolName: "team_list" });
		await lead.send({
			type: "host_tool_result",
			id: call.id,
			result: { content: [{ type: "text", text: "team roster" }], details: {} },
		});
		await turn.settled();
		const restored = await lead.request("set_active_tools", { tools: null });
		expect(restored).toMatchObject({
			success: true,
			data: { toolNames: expect.arrayContaining(["edit", "mcp__fixture_lookup"]) },
		});
		await lead.close();
	}, 30_000);

	it("only reports the Worker role for trusted Worker sessions", async () => {
		await using temp = await TempDir.create("@team-ordinary-yolo-");
		await using rpc = await startFixture(temp, "ordinary");
		const state = await rpc.request("get_state");
		expect(state).toMatchObject({ success: true, data: { approvalMode: "yolo" } });
		expect(state.data).not.toHaveProperty("desktopTeamWorker");
		await (await rpc.prompt("bash", { command: "printf regular > regular.txt" })).settled();
		expect(rpc.frames.filter(isSelect)).toHaveLength(0);
		expect(fs.readFileSync(path.join(rpc.cwd, "regular.txt"), "utf8")).toBe("regular");
		await rpc.close();
	}, 30_000);
});
