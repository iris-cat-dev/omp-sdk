import { posix } from "node:path";
import {
	type GenerateImageArgs,
	type GenerateImageRequestQuery,
	type InteractionUpdate,
	type ReadArgs,
	ReadFileNotFoundSchema,
	ReadResultSchema,
	ReadSuccessSchema,
	RequestContextEnvSchema,
	type WriteArgs,
	WriteRejectedSchema,
	WriteResultSchema,
	WriteStepOf,
	WriteSuccessSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { encodeBase64, parseImageMetadata } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import { sniffBase64ImageMimeType, validateImageInput } from "../../images/shared";
import type { GeneratedImage, ImageGenerationRequest } from "../../images/types";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGE_BASE64_LENGTH = Math.ceil(MAX_IMAGE_BYTES / 3) * 4;
export const CURSOR_IMAGE_MAX_FRAME_BYTES = MAX_IMAGE_BASE64_LENGTH + 64 * 1024;
const OUTPUT_NAME = "cursor-image.png";
const ASPECT_RATIOS: Record<string, true> = { "1:1": true, "4:3": true, "3:4": true, "16:9": true, "9:16": true };
const EXTENSIONS: Record<string, string> = {
	"image/png": "png",
	"image/jpeg": "jpg",
	"image/webp": "webp",
	"image/gif": "gif",
};

function imageError(
	message: string,
	kind: AIError.ProviderResponseErrorKind = "output",
): AIError.ProviderResponseError {
	return new AIError.ProviderResponseError(message, { provider: "cursor", kind });
}

/** A private virtual workspace: no provider-supplied path is ever used on the local filesystem. */
export class CursorImageTurn {
	readonly #root = `/tmp/omp-cursor-image-${crypto.randomUUID()}`;
	readonly #references = new Map<string, Uint8Array>();
	readonly #aspectRatio?: string;
	readonly environment = create(RequestContextEnvSchema, {
		projectFolder: this.#root,
		workspacePaths: [this.#root],
		sandboxEnabled: true,
	});
	readonly prompt: string;
	#callId?: string;
	#approved = false;
	#started = false;
	#frameBytes = 0;
	#written?: { data: Uint8Array; mimeType: string; path: string };
	image?: GeneratedImage;
	error?: AIError.ProviderResponseError;

	constructor(request: ImageGenerationRequest) {
		if (request.count !== undefined && request.count !== 1) {
			throw new AIError.ValidationError("Cursor managed image generation supports exactly one image");
		}
		if (request.imageSize !== undefined) {
			throw new AIError.ValidationError("Cursor manages image size; specify an aspect ratio instead");
		}
		if (request.aspectRatio !== undefined && !Object.hasOwn(ASPECT_RATIOS, request.aspectRatio)) {
			throw new AIError.ValidationError("Cursor supports aspect ratios 1:1, 4:3, 3:4, 16:9, and 9:16");
		}
		if (!request.prompt.trim()) throw new AIError.ValidationError("Cursor image generation requires a prompt");
		this.#aspectRatio = request.aspectRatio;
		const references = request.inputImages ?? [];
		if (references.length > 8) throw new AIError.ValidationError("Cursor accepts at most eight reference images");
		let referenceBytes = 0;
		for (const [index, image] of references.entries()) {
			validateImageInput(image);
			const mimeType = image.mimeType.toLowerCase();
			if (!Object.hasOwn(EXTENSIONS, mimeType)) {
				throw new AIError.ValidationError("Cursor reference images must be PNG, JPEG, WebP, or GIF");
			}
			const extension = EXTENSIONS[mimeType];
			if (image.data.length > MAX_IMAGE_BASE64_LENGTH) {
				throw new AIError.ValidationError("Cursor reference images exceed the byte limit");
			}
			const data = Buffer.from(image.data, "base64");
			referenceBytes += data.byteLength;
			if (referenceBytes > MAX_IMAGE_BYTES) {
				throw new AIError.ValidationError("Cursor reference images exceed the byte limit");
			}
			this.#references.set(posix.join(this.#root, `reference-${index + 1}.${extension}`), data);
		}
		this.prompt = `Generate exactly one image by calling the native GenerateImage tool once. Use the following arguments. Do not call other tools.\n${JSON.stringify(
			{
				description: request.prompt,
				filename: OUTPUT_NAME,
				...(this.#references.size ? { reference_image_paths: [...this.#references.keys()] } : {}),
				...(this.#aspectRatio ? { aspect_ratio: this.#aspectRatio } : {}),
			},
		)}`;
	}

	accountFrame(size: number): void {
		this.#frameBytes += size;
		if (this.#frameBytes > 3 * CURSOR_IMAGE_MAX_FRAME_BYTES) {
			throw imageError("Cursor image response exceeded the response size limit", "envelope");
		}
	}

	#matchesArguments(args: GenerateImageArgs): boolean {
		return (
			(!args.filePath || args.filePath === OUTPUT_NAME) &&
			(this.#aspectRatio === undefined || args.aspectRatio === this.#aspectRatio) &&
			args.referenceImagePaths.length === this.#references.size &&
			[...this.#references.keys()].every((path, index) => args.referenceImagePaths[index] === path)
		);
	}

	approve(request: GenerateImageRequestQuery): boolean {
		if (
			this.#approved ||
			!request.toolCallId ||
			(this.#callId !== undefined && this.#callId !== request.toolCallId) ||
			!request.args ||
			!this.#matchesArguments(request.args)
		) {
			return false;
		}
		this.#callId = request.toolCallId;
		this.#approved = true;
		return true;
	}

	/** A completed tool result is terminal; assistant text and Send frames are not image results. */
	observe(update: InteractionUpdate): boolean {
		const event = update.message;
		if (event.case !== "toolCallStarted" && event.case !== "toolCallCompleted") return false;
		const { callId, toolCall } = event.value;
		const tool = toolCall?.tool;
		if (tool?.case !== "generateImageToolCall") return false;
		if (!callId || (this.#callId !== undefined && this.#callId !== callId)) {
			throw imageError("Cursor attempted more than one image call", "envelope");
		}
		if (tool.value.args && !this.#matchesArguments(tool.value.args)) {
			throw imageError("Cursor image tool did not use the requested image arguments", "envelope");
		}
		if (event.case === "toolCallStarted") {
			this.#callId = callId;
			this.#started = true;
			return false;
		}
		if (!this.#started) throw imageError("Cursor completed an unrecognized image call", "envelope");
		const outcome = tool.value.result?.result;
		if (outcome?.case === "error") {
			const blocked = /content (?:policy|safety)|moderation/i.test(outcome.value.error);
			this.error = blocked
				? imageError("Cursor blocked the image under its content policy", "content-blocked")
				: imageError("Cursor's image tool rejected the request; check your account or adjust the prompt");
		} else if (outcome?.case === "success") {
			const { filePath, imageData } = outcome.value;
			const written = this.#written;
			if (!this.#allowedOutputPath(filePath) || (written && written.path !== filePath)) {
				throw imageError("Cursor reported an image outside the isolated workspace", "envelope");
			}
			if (imageData && imageData.length <= MAX_IMAGE_BASE64_LENGTH) {
				const mimeType =
					sniffBase64ImageMimeType(imageData) ?? parseImageMetadata(Buffer.from(imageData, "base64"))?.mimeType;
				if (mimeType && Object.hasOwn(EXTENSIONS, mimeType)) {
					try {
						validateImageInput({ data: imageData, mimeType });
					} catch {
						throw imageError("Cursor returned malformed image data", "envelope");
					}
					this.image = { data: imageData, mimeType };
				}
			} else if (!imageData && written) {
				this.image = { data: encodeBase64(written.data), mimeType: written.mimeType };
			}
			if (!this.image) this.error = imageError("Cursor returned no usable image data", "empty-output");
		} else {
			this.error = imageError("Cursor did not report an image tool outcome", "envelope");
		}
		return true;
	}

	#allowedOutputPath(path: string): boolean {
		const folder = posix.join(this.#root, "assets");
		return posix.dirname(path) === folder && /^cursor-image\.(?:png|jpe?g|webp|gif)$/.test(posix.basename(path));
	}

	read(args: ReadArgs) {
		const data = this.#references.get(args.path);
		if (
			!this.#started ||
			(args.toolCallId && args.toolCallId !== this.#callId) ||
			!data ||
			args.offset !== undefined ||
			args.limit !== undefined
		) {
			return create(ReadResultSchema, {
				result: { case: "fileNotFound", value: create(ReadFileNotFoundSchema, { path: args.path }) },
			});
		}
		return create(ReadResultSchema, {
			result: {
				case: "success",
				value: create(ReadSuccessSchema, {
					path: args.path,
					fileSize: BigInt(data.byteLength),
					output: { case: "data", value: data },
				}),
			},
		});
	}

	write(args: WriteArgs) {
		const reject = () =>
			create(WriteResultSchema, {
				result: {
					case: "rejected",
					value: create(WriteRejectedSchema, {
						path: args.path,
						reason: "Only the requested bounded image output is allowed",
					}),
				},
			});
		const data = args.fileBytes;
		if (
			!this.#started ||
			(args.toolCallId && args.toolCallId !== this.#callId) ||
			this.#written ||
			args.partOfAnotherToolCall !== WriteStepOf.GENERATE_IMAGE ||
			!this.#allowedOutputPath(args.path) ||
			!data.byteLength ||
			data.byteLength > MAX_IMAGE_BYTES
		) {
			return reject();
		}
		const mimeType = parseImageMetadata(data)?.mimeType;
		if (!mimeType || !Object.hasOwn(EXTENSIONS, mimeType)) return reject();
		this.#written = { data, mimeType, path: args.path };
		return create(WriteResultSchema, {
			result: {
				case: "success",
				value: create(WriteSuccessSchema, { path: args.path, fileSize: data.byteLength }),
			},
		});
	}
}
