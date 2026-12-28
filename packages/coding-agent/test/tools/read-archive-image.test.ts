import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as zlib from "node:zlib";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { MAX_IMAGE_INPUT_BYTES } from "@oh-my-pi/pi-tui/chat/image-loading";
import type { ReadToolDetails } from "@oh-my-pi/pi-tui/tools/read";
import { __resetDirsFromEnvForTests, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as ar from "@oh-my-pi/pi-utils/ar";
import { Image } from "@oh-my-pi/pi-utils/runtime-image";
import { restoreEnvValue } from "../helpers/settings-test-state";

const ONE_PX_PNG = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	"base64",
);

const CRC32_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let i = 0; i < 256; i++) {
		let c = i;
		for (let j = 0; j < 8; j++) {
			c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		}
		table[i] = c >>> 0;
	}
	return table;
})();

function crc32(bytes: Uint8Array): number {
	let crc = 0xffffffff;
	for (let i = 0; i < bytes.byteLength; i++) {
		crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
	}
	return (crc ^ 0xffffffff) >>> 0;
}

function buildUnmarkedZip(entries: ReadonlyArray<{ rawName: Uint8Array; payload: Uint8Array }>): Uint8Array {
	const localParts: Uint8Array[] = [];
	const centralParts: Uint8Array[] = [];
	let localSize = 0;
	let centralSize = 0;

	for (const { rawName, payload } of entries) {
		const deflated = zlib.deflateRawSync(payload);
		const body = deflated.byteLength < payload.byteLength ? deflated : payload;
		const method = body === payload ? 0 : 8;
		const checksum = crc32(payload);

		const local = new Uint8Array(30 + rawName.byteLength);
		const localView = new DataView(local.buffer);
		localView.setUint32(0, 0x04034b50, true);
		localView.setUint16(4, 20, true);
		localView.setUint16(6, 0, true); // no UTF-8 flag
		localView.setUint16(8, method, true);
		localView.setUint32(14, checksum, true);
		localView.setUint32(18, body.byteLength, true);
		localView.setUint32(22, payload.byteLength, true);
		localView.setUint16(26, rawName.byteLength, true);
		local.set(rawName, 30);
		localParts.push(local, body);

		const central = new Uint8Array(46 + rawName.byteLength);
		const centralView = new DataView(central.buffer);
		centralView.setUint32(0, 0x02014b50, true);
		centralView.setUint16(4, (3 << 8) | 20, true);
		centralView.setUint16(6, 20, true);
		centralView.setUint16(8, 0, true); // no UTF-8 flag
		centralView.setUint16(10, method, true);
		centralView.setUint32(16, checksum, true);
		centralView.setUint32(20, body.byteLength, true);
		centralView.setUint32(24, payload.byteLength, true);
		centralView.setUint16(28, rawName.byteLength, true);
		centralView.setUint32(38, (0o100644 << 16) >>> 0, true);
		centralView.setUint32(42, localSize, true);
		central.set(rawName, 46);
		centralParts.push(central);

		localSize += local.byteLength + body.byteLength;
		centralSize += central.byteLength;
	}

	const eocd = new Uint8Array(22);
	const eocdView = new DataView(eocd.buffer);
	eocdView.setUint32(0, 0x06054b50, true);
	eocdView.setUint16(8, entries.length, true);
	eocdView.setUint16(10, entries.length, true);
	eocdView.setUint32(12, centralSize, true);
	eocdView.setUint32(16, localSize, true);

	const out = new Uint8Array(localSize + centralSize + eocd.byteLength);
	let offset = 0;
	for (const part of [...localParts, ...centralParts, eocd]) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function makeSession(cwd: string, options?: { autoResize?: boolean; textOnlyModel?: boolean }): ToolSession {
	const model = createMockModel({ id: options?.textOnlyModel ? "text-only" : "vision" });
	if (!options?.textOnlyModel) model.input.push("image");
	return {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		getActiveModel: () => model,
		settings: Settings.isolated({ "images.autoResize": options?.autoResize ?? false }),
	};
}

function textOf(result: AgentToolResult<ReadToolDetails>): string {
	return result.content
		.filter(content => content.type === "text")
		.map(content => content.text)
		.join("\n");
}

describe("Image archive members", () => {
	let temp: TempDir;
	let originalAgentDir: string | undefined;
	let originalOmpProfile: string | undefined;
	let originalPiProfile: string | undefined;

	beforeEach(async () => {
		temp = await TempDir.create("@read-archive-image-");
		originalAgentDir = process.env.PI_CODING_AGENT_DIR;
		originalOmpProfile = process.env.OMP_PROFILE;
		originalPiProfile = process.env.PI_PROFILE;
		setAgentDir(temp.join("agent"));
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		restoreEnvValue("PI_CODING_AGENT_DIR", originalAgentDir);
		restoreEnvValue("OMP_PROFILE", originalOmpProfile);
		restoreEnvValue("PI_PROFILE", originalPiProfile);
		__resetDirsFromEnvForTests();
		await temp.remove();
	});

	it("reads a JPEG image inside a ZIP archive as an ImageContent block", async () => {
		const jpegBytes = await new Image(ONE_PX_PNG).resize(4, 3).jpeg().bytes();
		const archivePath = temp.join("photos.zip");
		await ar.writeArchive(archivePath, "zip", [["photos/sample.jpg", jpegBytes]]);

		const result = await new ReadTool(makeSession(temp.path())).execute("zip-jpeg", {
			path: `${archivePath}:photos/sample.jpg`,
		});

		const image = result.content.find(block => block.type === "image");
		expect(image).toBeDefined();
		expect(image?.type === "image" ? image.mimeType : undefined).toBe("image/jpeg");
		expect(image?.type === "image" ? Buffer.from(image.data, "base64").subarray(0, 3) : undefined).toEqual(
			Buffer.from([0xff, 0xd8, 0xff]),
		);
		const text = textOf(result);
		expect(text).toContain("photos/sample.jpg");
		expect(text).toContain("[image/jpeg]");
		expect(text).toContain("4x3");
		expect(result.details?.resolvedPath).toBe(`${archivePath}:photos/sample.jpg`);
		expect(result.details?.contentType).toBe("image/jpeg");
	});

	it("detects image format by magic bytes rather than extension (PNG disguised as .jpg)", async () => {
		const archivePath = temp.join("disguised.zip");
		await ar.writeArchive(archivePath, "zip", [["images/fake.jpg", ONE_PX_PNG]]);

		const result = await new ReadTool(makeSession(temp.path())).execute("zip-disguised-png", {
			path: `${archivePath}:images/fake.jpg`,
		});

		const image = result.content.find(block => block.type === "image");
		expect(image).toBeDefined();
		expect(image?.type === "image" ? image.mimeType : undefined).toBe("image/png");
		const text = textOf(result);
		expect(text).toContain("images/fake.jpg");
		expect(text).toContain("[image/png]");
		expect(text).not.toContain("[image/jpeg]");
		expect(result.details?.contentType).toBe("image/png");
	});

	it("reads an image inside a ZIP with an unmarked GBK Chinese filename", async () => {
		// GBK bytes for "中文目录/截图.png" without UTF-8 flag or 0x7075 extra field
		const gbkName = new Uint8Array([
			0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xbf, 0xc2, 0xbc, 0x2f, 0xbd, 0xd8, 0xcd, 0xbc, 0x2e, 0x70, 0x6e, 0x67,
		]);
		const archivePath = temp.join("gbk-images.zip");
		await Bun.write(archivePath, buildUnmarkedZip([{ rawName: gbkName, payload: ONE_PX_PNG }]));

		const tool = new ReadTool(makeSession(temp.path()));
		const listing = await tool.execute("zip-gbk-list", { path: `${archivePath}:中文目录` });
		expect(textOf(listing)).toContain("截图.png");

		const result = await tool.execute("zip-gbk-image", { path: `${archivePath}:中文目录/截图.png` });
		const image = result.content.find(block => block.type === "image");
		expect(image).toBeDefined();
		expect(image?.type === "image" ? image.mimeType : undefined).toBe("image/png");
		expect(textOf(result)).toContain("中文目录/截图.png");
		expect(result.details?.resolvedPath).toBe(`${archivePath}:中文目录/截图.png`);
	});

	it("resizes large-dimension archive images when autoResize is enabled and includes dimension note", async () => {
		const largePng = await new Image(ONE_PX_PNG).resize(2200, 1100).png().bytes();
		const archivePath = temp.join("large-dim.zip");
		await ar.writeArchive(archivePath, "zip", [["wide.png", largePng]]);

		const result = await new ReadTool(makeSession(temp.path(), { autoResize: true })).execute("zip-resize", {
			path: `${archivePath}:wide.png`,
		});

		const image = result.content.find(block => block.type === "image");
		expect(image).toBeDefined();
		const text = textOf(result);
		expect(text).toContain("wide.png");
		expect(text).toContain("original 2200x1100");
		expect(text).toContain("displayed at 1568x784");
	});

	it("rejects oversized archive images (> MAX_IMAGE_INPUT_BYTES) safely without OOM", async () => {
		// Valid PNG header + IHDR padded past MAX_IMAGE_INPUT_BYTES (deflates to ~20 KiB in the ZIP)
		const oversizedPng = new Uint8Array(MAX_IMAGE_INPUT_BYTES + 1024);
		oversizedPng.set(ONE_PX_PNG, 0);
		const archivePath = temp.join("oversized-image.zip");
		await ar.writeArchive(archivePath, "zip", [["huge.png", oversizedPng]]);

		await expect(
			new ReadTool(makeSession(temp.path())).execute("zip-oversized-image", {
				path: `${archivePath}:huge.png`,
			}),
		).rejects.toThrow("Image file too large");
	});

	it("keeps binary error for non-image binary members and preserves text/directory reads", async () => {
		const archivePath = temp.join("mixed.zip");
		await ar.writeArchive(archivePath, "zip", [
			["notes/readme.txt", new TextEncoder().encode("hello archive\nline 2\n")],
			["blobs/raw.bin", new Uint8Array([0x00, 0xff, 0x01, 0x02, 0x03])],
			["imgs/pixel.png", ONE_PX_PNG],
		]);

		const tool = new ReadTool(makeSession(temp.path()));

		const rootListing = await tool.execute("mixed-dir", { path: archivePath });
		expect(textOf(rootListing)).toContain("notes/");
		expect(textOf(rootListing)).toContain("blobs/");
		expect(textOf(rootListing)).toContain("imgs/");

		const textRead = await tool.execute("mixed-text", { path: `${archivePath}:notes/readme.txt` });
		expect(textOf(textRead)).toContain("hello archive");
		expect(textRead.content.some(block => block.type === "image")).toBe(false);

		const binaryRead = await tool.execute("mixed-bin", { path: `${archivePath}:blobs/raw.bin` });
		expect(textOf(binaryRead)).toContain("[Cannot read binary archive entry 'blobs/raw.bin' (5B)]");
		expect(binaryRead.content.some(block => block.type === "image")).toBe(false);
	});

	it("returns image metadata without pixels for text-only models and rejects corrupt image bytes", async () => {
		const archivePath = temp.join("edge-images.zip");
		const corruptPng = new Uint8Array(64);
		corruptPng.set(ONE_PX_PNG.subarray(0, 26), 0); // valid PNG magic + IHDR, truncated/corrupt body
		await ar.writeArchive(archivePath, "zip", [
			["ok.png", ONE_PX_PNG],
			["corrupt.png", corruptPng],
		]);

		const textOnlyResult = await new ReadTool(makeSession(temp.path(), { textOnlyModel: true })).execute(
			"zip-text-only",
			{ path: `${archivePath}:ok.png` },
		);
		expect(textOnlyResult.content.some(block => block.type === "image")).toBe(false);
		expect(textOf(textOnlyResult)).toContain("Image metadata:");
		expect(textOf(textOnlyResult)).toContain("- MIME: image/png");
		expect(textOf(textOnlyResult)).toContain("- Dimensions: 1x1");

		await expect(
			new ReadTool(makeSession(temp.path())).execute("zip-corrupt-png", {
				path: `${archivePath}:corrupt.png`,
			}),
		).rejects.toThrow("is not a decodable image/png image");
	});
});
