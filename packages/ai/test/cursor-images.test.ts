import { describe, expect, it } from "bun:test";
import {
	AgentClientMessageSchema,
	type AgentServerMessage,
	AgentServerMessageSchema,
	BidiAppendRequestSchema,
	type ExecServerMessage,
	ExecServerMessageSchema,
	GenerateImageArgsSchema,
	GenerateImageRequestQuerySchema,
	type GenerateImageResult,
	GenerateImageResultSchema,
	GenerateImageToolCallSchema,
	InteractionQuerySchema,
	InteractionUpdateSchema,
	ReadArgsSchema,
	RequestContextArgsSchema,
	ToolCallCompletedUpdateSchema,
	ToolCallSchema,
	ToolCallStartedUpdateSchema,
	WriteArgsSchema,
	WriteStepOf,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import {
	CURSOR_BIDI_APPEND_PATH,
	CURSOR_CLIENT_VERSION,
	CURSOR_DEFAULT_BASE_URL,
	CURSOR_RUN_SSE_PATH,
} from "@oh-my-pi/pi-catalog/wire/cursor";
import { ProviderResponseError, ValidationError } from "../src/error";
import { generateImage, isImageGenerationApi } from "../src/images";
import { frameConnectMessage } from "../src/providers/connect-frame";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFioAAAAASUVORK5CYII=";
const TOKEN = "test-cursor-bearer";
const CALL_ID = "image-call";
const MODEL = getBundledModel("cursor", "managed-image");

function cursorImageWire(outcome: GenerateImageResult["result"], { inline = true, edit = false } = {}) {
	let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
	let workspace: string | undefined;
	let reference: string | undefined;
	let runCount = 0;
	const emit = (message: AgentServerMessage["message"]) => {
		if (!sink) throw new Error("Missing fake Cursor stream");
		sink.enqueue(
			frameConnectMessage(toBinary(AgentServerMessageSchema, create(AgentServerMessageSchema, { message }))),
		);
	};
	const emitExec = (id: number, message: ExecServerMessage["message"]) => {
		emit({ case: "execServerMessage", value: create(ExecServerMessageSchema, { id, message }) });
	};
	const args = () =>
		create(GenerateImageArgsSchema, {
			description: "A blue circle drawn on white paper",
			filePath: "cursor-image.png",
			referenceImagePaths: reference ? [reference] : [],
			aspectRatio: edit ? "4:3" : undefined,
		});
	const toolCall = (result?: GenerateImageResult) =>
		create(ToolCallSchema, {
			tool: { case: "generateImageToolCall", value: create(GenerateImageToolCallSchema, { args: args(), result }) },
		});
	const emitWrite = (id: number, path: string) =>
		emitExec(id, {
			case: "writeArgs",
			value: create(WriteArgsSchema, {
				path,
				fileBytes: Buffer.from(PNG, "base64"),
				partOfAnotherToolCall: WriteStepOf.GENERATE_IMAGE,
			}),
		});
	const fetch: FetchImpl = async (input, init) => {
		const url = new URL(String(input));
		expect(url.origin).toBe(CURSOR_DEFAULT_BASE_URL);
		expect(init?.method).toBe("POST");
		expect(init?.redirect).toBe("error");
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		expect(headers.get("x-cursor-client-version")).toBe(CURSOR_CLIENT_VERSION);
		expect(headers.get("x-cursor-agent-allowed-tools")).toBe("generate_image_tool_call");
		if (url.pathname === CURSOR_RUN_SSE_PATH) {
			runCount++;
			return new Response(
				new ReadableStream<Uint8Array>({
					start(controller) {
						sink = controller;
					},
				}),
			);
		}
		expect(url.pathname).toBe(CURSOR_BIDI_APPEND_PATH);
		if (!(init?.body instanceof Uint8Array)) throw new Error("Missing Cursor append body");
		const append = fromBinary(BidiAppendRequestSchema, init.body);
		if (!append.dataBinary) throw new Error("Missing Cursor append frame");
		const client = fromBinary(AgentClientMessageSchema, append.dataBinary).message;
		if (client.case === "runRequest") {
			const action = client.value.action?.action;
			if (action?.case !== "userMessageAction") throw new Error("Missing Cursor user action");
			const environment = action.value.requestContext?.env;
			if (!environment?.projectFolder) throw new Error("Missing isolated Cursor workspace");
			workspace = environment.projectFolder;
			expect(workspace).toMatch(/^\/tmp\/omp-cursor-image-/);
			expect(environment.workspacePaths).toEqual([workspace]);
			expect(environment?.sandboxEnabled).toBe(true);
			expect(client.value.requestedModel?.modelId).toBe("grok-4.6");
			const text = action.value.userMessage?.text ?? "";
			if (edit) {
				reference = `${workspace}/reference-1.png`;
				expect(text).toContain(reference);
				expect(text).toContain('"aspect_ratio":"4:3"');
			}
			emitExec(1, { case: "requestContextArgs", value: create(RequestContextArgsSchema) });
		} else if (client.case === "execClientMessage") {
			const exec = client.value.message;
			if (exec.case === "requestContextResult" && exec.value.result.case === "success") {
				expect(exec.value.result.value.requestContext?.env?.projectFolder).toBe(workspace);
				emit({
					case: "interactionQuery",
					value: create(InteractionQuerySchema, {
						id: 1,
						query: {
							case: "generateImageRequestQuery",
							value: create(GenerateImageRequestQuerySchema, { toolCallId: CALL_ID, args: args() }),
						},
					}),
				});
			} else if (exec.case === "readResult") {
				const result = exec.value.result;
				if (result.case !== "success") throw new Error("Image reference was rejected");
				expect(result.value.output).toEqual({ case: "data", value: new Uint8Array(Buffer.from(PNG, "base64")) });
				emitWrite(3, "/tmp/outside.png");
			} else if (exec.case === "writeResult") {
				if (client.value.id === 3) {
					expect(exec.value.result.case).toBe("rejected");
					emitWrite(4, `${workspace}/assets/cursor-image.png`);
				} else {
					expect(exec.value.result.case).toBe("success");
					const result =
						outcome.case === "success"
							? {
									case: "success" as const,
									value: { filePath: `${workspace}/assets/cursor-image.png`, imageData: inline ? PNG : "" },
								}
							: outcome;
					emit({
						case: "interactionUpdate",
						value: create(InteractionUpdateSchema, {
							message: {
								case: "toolCallCompleted",
								value: create(ToolCallCompletedUpdateSchema, {
									callId: CALL_ID,
									toolCall: toolCall(create(GenerateImageResultSchema, { result })),
								}),
							},
						}),
					});
				}
			}
		} else if (client.case === "interactionResponse") {
			const response = client.value.result;
			if (response.case !== "generateImageRequestResponse") throw new Error("Missing Cursor image approval");
			expect(response.value.result.case).toBe("approved");
			emit({
				case: "interactionUpdate",
				value: create(InteractionUpdateSchema, {
					message: {
						case: "toolCallStarted",
						value: create(ToolCallStartedUpdateSchema, { callId: CALL_ID, toolCall: toolCall() }),
					},
				}),
			});
			if (reference) {
				emitExec(2, { case: "readArgs", value: create(ReadArgsSchema, { path: reference, toolCallId: CALL_ID }) });
			} else {
				emitWrite(4, `${workspace}/assets/cursor-image.png`);
			}
		}
		return new Response(null, { status: 200 });
	};
	return { fetch, runCount: () => runCount };
}

const success = { case: "success" as const, value: { filePath: "", imageData: "" } };

describe("Cursor managed images", () => {
	it("dispatches through the image-only catalog row with native reference and aspect-ratio frames", async () => {
		expect(MODEL).toMatchObject({ provider: "cursor", api: "cursor-images", kind: "image", supportsTools: false });
		expect(isImageGenerationApi(MODEL.api)).toBe(true);
		const wire = cursorImageWire(success, { edit: true });
		const result = await generateImage(
			MODEL,
			{
				prompt: "A blue circle drawn on white paper",
				inputImages: [{ data: PNG, mimeType: "image/png" }],
				aspectRatio: "4:3",
			},
			{ apiKey: TOKEN, fetch: wire.fetch },
		);
		expect(result.images).toEqual([{ data: PNG, mimeType: "image/png" }]);
		expect(result.model).toBeUndefined();
		expect(wire.runCount()).toBe(1);
	});

	it("returns a captured binary image only after the correlated native success", async () => {
		const wire = cursorImageWire(success, { inline: false });
		await expect(
			generateImage(MODEL, { prompt: "A blue circle drawn on white paper" }, { apiKey: TOKEN, fetch: wire.fetch }),
		).resolves.toMatchObject({ images: [{ data: PNG, mimeType: "image/png" }] });
	});

	it("rejects native tool errors without exposing their payload or replaying the turn", async () => {
		const wire = cursorImageWire({ case: "error", value: { error: "private provider detail" } });
		let authResolutions = 0;
		const error = await generateImage(
			MODEL,
			{ prompt: "A blue circle drawn on white paper" },
			{
				apiKey: () => {
					authResolutions++;
					return TOKEN;
				},
				fetch: wire.fetch,
			},
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(ProviderResponseError);
		expect((error as Error).message).not.toContain("private provider detail");
		expect(wire.runCount()).toBe(1);
		expect(authResolutions).toBe(1);
	});

	it("rejects custom origins and unsupported counts before resolving credentials", async () => {
		let attempts = 0;
		const apiKey = () => {
			attempts++;
			return TOKEN;
		};
		const fetch: FetchImpl = async () => {
			throw new Error("Unexpected dispatch");
		};
		await expect(
			generateImage(
				{ ...MODEL, baseUrl: "https://api2.cursor.sh.example.test" },
				{ prompt: "paint" },
				{ apiKey, fetch },
			),
		).rejects.toBeInstanceOf(ValidationError);
		await expect(generateImage(MODEL, { prompt: "paint", count: 2 }, { apiKey, fetch })).rejects.toBeInstanceOf(
			ValidationError,
		);
		expect(attempts).toBe(0);
	});

	it("cancels an in-flight run with the caller's abort reason", async () => {
		const started = Promise.withResolvers<AbortSignal | null | undefined>();
		const controller = new AbortController();
		const fetch: FetchImpl = async (input, init) => {
			if (String(input).endsWith(CURSOR_RUN_SSE_PATH)) {
				started.resolve(init?.signal);
				const response = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => response.reject(init.signal?.reason), { once: true });
				return response.promise;
			}
			return new Response(null, { status: 200 });
		};
		const pending = generateImage(
			MODEL,
			{ prompt: "A blue circle drawn on white paper" },
			{ apiKey: TOKEN, fetch, signal: controller.signal },
		);
		const dispatchedSignal = await started.promise;
		const reason = new Error("Cancelled workflow image");
		controller.abort(reason);
		await expect(pending).rejects.toBe(reason);
		expect(dispatchedSignal?.aborted).toBe(true);
	});
});
