import { describe, expect, test } from "bun:test";
import { writeUInt16LE, writeUInt32LE } from "../../src/ar/bytes";
import { crc32 } from "../../src/ar/checksums";
import { ArchiveError } from "../../src/ar/error";
import { DEFAULT_ARCHIVE_LIMITS } from "../../src/ar/limits";
import { ArchiveReader } from "../../src/ar/reader";
import { type ByteSource, memoryByteSource } from "../../src/ar/source";
import type { ArchiveIndexEntry } from "../../src/ar/types";
import { encodeZip, readZip, readZipEager, sniffZip } from "../../src/ar/zip";
import { arFixture as fixture } from "./fixtures";

const ENCODER = new TextEncoder();
const DECODER = new TextDecoder();

function findEntry(entries: ArchiveIndexEntry[], memberPath: string): ArchiveIndexEntry {
	const entry = entries.find(candidate => candidate.path === memberPath);
	if (!entry) throw new Error(`Missing test ZIP entry ${memberPath}`);
	return entry;
}

async function readMember(entry: ArchiveIndexEntry): Promise<Uint8Array> {
	if (entry.storage?.type !== "member") throw new Error(`Test ZIP entry ${entry.path} is not a member`);
	return entry.storage.source.read(entry.size, entry.path);
}

function countingSource(bytes: Uint8Array): ByteSource & { reads: Array<readonly [number, number]> } {
	const reads: Array<readonly [number, number]> = [];
	return {
		size: bytes.byteLength,
		reads,
		async read(start, end) {
			reads.push([start, end]);
			if (start < 0 || end < start || end > bytes.byteLength) throw new ArchiveError("test range out of bounds");
			return bytes.subarray(start, end);
		},
	};
}

function readUInt16(bytes: Uint8Array, offset: number): number {
	return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readUInt32(bytes: Uint8Array, offset: number): number {
	return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0;
}

function findSignature(bytes: Uint8Array, signature: number): number {
	for (let offset = 0; offset + 4 <= bytes.byteLength; offset++) {
		if (readUInt32(bytes, offset) === signature) return offset;
	}
	throw new Error(`Missing test signature ${signature.toString(16)}`);
}

function* zip64CountMembers(): Generator<readonly [string, Uint8Array]> {
	for (let index = 0; index < 0xffff; index++) yield [`empty-${index}`, new Uint8Array()] as const;
}

describe("ZIP fixtures", () => {
	test("indexes the central directory with bounded ranged reads and extracts stored and deflated members", async () => {
		const bytes = await fixture("zip-basic.zip");
		expect(sniffZip(bytes)).toBe(true);
		const source = countingSource(bytes);
		const entries = await readZip(source, { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(source.reads.length).toBeLessThanOrEqual(3);
		expect(entries.map(entry => entry.path).sort()).toEqual(["nested/repeated.txt", "plain.txt"]);
		const reader = new ArchiveReader("zip", entries);
		expect(reader.listDirectory().map(entry => [entry.name, entry.isDirectory])).toEqual([
			["nested", true],
			["plain.txt", false],
		]);
		expect(DECODER.decode(await readMember(findEntry(entries, "plain.txt")))).toBe("stored payload\n");
		expect(DECODER.decode(await readMember(findEntry(entries, "nested/repeated.txt")))).toContain("compress me");
		expect(findEntry(entries, "plain.txt").mtimeMs).toBeNumber();
	});

	test.each([
		["zip-bzip2.zip", "BZIP2 (12)"],
		["zip-lzma.zip", "LZMA (14)"],
		["zip-zstd.zip", "deprecated Zstandard (20)"],
		["zip-zstd93.zip", "Zstandard (93)"],
		["zip-xz.zip", "XZ (95)"],
	] as const)("extracts %s using %s", async fixtureName => {
		const entries = await readZip(memoryByteSource(await fixture(fixtureName)), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(DECODER.decode(await readMember(findEntry(entries, "nested/repeated.txt")))).toBe(
			"compress me compress me compress me compress me compress me compress me compress me compress me\n",
		);
	});

	test("reads ZIP64 entry metadata, data descriptors, and windows-1252 names", async () => {
		const zip64 = await readZip(memoryByteSource(await fixture("zip-zip64.zip")), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(DECODER.decode(await readMember(findEntry(zip64, "zip64.txt")))).toBe("zip64 payload\n");
		const descriptor = await readZip(memoryByteSource(await fixture("zip-descriptor.zip")), {
			limits: DEFAULT_ARCHIVE_LIMITS,
		});
		expect(DECODER.decode(await readMember(findEntry(descriptor, "descriptor.txt")))).toBe(
			"descriptor payload\n".repeat(8),
		);
		const legacy = await readZip(memoryByteSource(await fixture("zip-legacy-name.zip")), {
			limits: DEFAULT_ARCHIVE_LIMITS,
		});
		expect(DECODER.decode(await readMember(findEntry(legacy, "café.txt")))).toBe("legacy name\n");
	});

	test("surfaces Unix modes and resolves a symlink whose payload is read while indexing", async () => {
		const entries = await readZip(memoryByteSource(await fixture("zip-symlink-mode.zip")), {
			limits: DEFAULT_ARCHIVE_LIMITS,
		});
		const executable = findEntry(entries, "bin/run.sh");
		expect(executable.mode! & 0o170000).toBe(0o100000);
		expect(executable.mode! & 0o111).toBe(0o111);
		expect(executable.mtimeMs).toBeNumber();
		const link = findEntry(entries, "current");
		expect(link.mode! & 0o170000).toBe(0o120000);
		expect(link.storage).toEqual({ type: "link", targetPath: "bin/run.sh", resolveTarget: true });
		const reader = new ArchiveReader("zip", entries);
		expect(DECODER.decode((await reader.readFile("current")).bytes)).toContain("zip mode");
	});
});

test("encodeZip round-trips lazily and through the eager document-converter API", async () => {
	const encoded = await encodeZip([
		["small.bin", new Uint8Array([0, 1, 2, 255])],
		["nested/repeated.txt", ENCODER.encode("highly compressible ".repeat(30))],
	] as const);
	expect(sniffZip(encoded)).toBe(true);
	const entries = await readZip(memoryByteSource(encoded), { limits: DEFAULT_ARCHIVE_LIMITS });
	expect(await readMember(findEntry(entries, "small.bin"))).toEqual(new Uint8Array([0, 1, 2, 255]));
	const eager = await readZipEager(encoded);
	expect(DECODER.decode(eager.get("nested/repeated.txt"))).toBe("highly compressible ".repeat(30));
	await expect(encodeZip([["../escape", new Uint8Array()]] as const)).rejects.toBeInstanceOf(ArchiveError);
});

test("encodeZip emits interoperable ZIP64 end records at the 16-bit entry-count boundary", async () => {
	const bytes = await encodeZip(zip64CountMembers());
	const entries = await readZip(memoryByteSource(bytes), { limits: DEFAULT_ARCHIVE_LIMITS });
	expect(entries).toHaveLength(0xffff);
	expect(findEntry(entries, "empty-65534").size).toBe(0);
});

test("drops traversal names and rejects encryption, truncation, unsupported methods, and corrupt payloads", async () => {
	const traversal = await readZip(memoryByteSource(await fixture("zip-traversal.zip")), {
		limits: DEFAULT_ARCHIVE_LIMITS,
	});
	expect(traversal).toEqual([]);

	await expect(
		readZip(memoryByteSource(await fixture("zip-encrypted.zip")), { limits: DEFAULT_ARCHIVE_LIMITS }),
	).rejects.toThrow("Encrypted ZIP member");
	await expect(
		readZip(memoryByteSource((await fixture("zip-basic.zip")).subarray(0, 40)), { limits: DEFAULT_ARCHIVE_LIMITS }),
	).rejects.toBeInstanceOf(ArchiveError);

	const unsupported = (await fixture("zip-descriptor.zip")).slice();
	const centralOffset = findSignature(unsupported, 0x02014b50);
	unsupported[8] = 9;
	unsupported[9] = 0;
	unsupported[centralOffset + 10] = 9;
	unsupported[centralOffset + 11] = 0;
	const unsupportedEntries = await readZip(memoryByteSource(unsupported), { limits: DEFAULT_ARCHIVE_LIMITS });
	await expect(readMember(findEntry(unsupportedEntries, "descriptor.txt"))).rejects.toThrow(
		"Unsupported ZIP compression method 9",
	);

	const corrupt = (await fixture("zip-basic.zip")).slice();
	const localNameLength = readUInt16(corrupt, 26);
	const localExtraLength = readUInt16(corrupt, 28);
	corrupt[30 + localNameLength + localExtraLength] ^= 1;
	const corruptEntries = await readZip(memoryByteSource(corrupt), { limits: DEFAULT_ARCHIVE_LIMITS });
	await expect(readMember(findEntry(corruptEntries, "plain.txt"))).rejects.toThrow("CRC mismatch");
});

test("enforces entry, index, member, and path limits before metadata-driven work", async () => {
	const bytes = await fixture("zip-basic.zip");
	for (const limits of [
		{ ...DEFAULT_ARCHIVE_LIMITS, maxEntries: 1 },
		{ ...DEFAULT_ARCHIVE_LIMITS, maxIndexSize: 8 },
		{ ...DEFAULT_ARCHIVE_LIMITS, maxMemberSize: 8 },
		{ ...DEFAULT_ARCHIVE_LIMITS, maxPathBytes: 4 },
	]) {
		await expect(readZip(memoryByteSource(bytes), { limits })).rejects.toBeInstanceOf(ArchiveError);
	}
});

interface RawZipSpec {
	rawName: Uint8Array;
	flags: number;
	payload: Uint8Array;
	centralExtra?: Uint8Array;
}

function buildRawZip(specs: readonly RawZipSpec[]): Uint8Array {
	const localParts: Uint8Array[] = [];
	const centralParts: Uint8Array[] = [];
	let localSize = 0;
	let centralSize = 0;

	for (const spec of specs) {
		const checksum = crc32(spec.payload);
		const local = new Uint8Array(30 + spec.rawName.byteLength);
		writeUInt32LE(local, 0, 0x04034b50);
		writeUInt16LE(local, 4, 20);
		writeUInt16LE(local, 6, spec.flags);
		writeUInt16LE(local, 8, 0);
		writeUInt32LE(local, 14, checksum);
		writeUInt32LE(local, 18, spec.payload.byteLength);
		writeUInt32LE(local, 22, spec.payload.byteLength);
		writeUInt16LE(local, 26, spec.rawName.byteLength);
		local.set(spec.rawName, 30);
		localParts.push(local, spec.payload);

		const extra = spec.centralExtra ?? new Uint8Array();
		const central = new Uint8Array(46 + spec.rawName.byteLength + extra.byteLength);
		writeUInt32LE(central, 0, 0x02014b50);
		writeUInt16LE(central, 4, (3 << 8) | 20);
		writeUInt16LE(central, 6, 20);
		writeUInt16LE(central, 8, spec.flags);
		writeUInt16LE(central, 10, 0);
		writeUInt32LE(central, 16, checksum);
		writeUInt32LE(central, 20, spec.payload.byteLength);
		writeUInt32LE(central, 24, spec.payload.byteLength);
		writeUInt16LE(central, 28, spec.rawName.byteLength);
		writeUInt16LE(central, 30, extra.byteLength);
		writeUInt32LE(central, 38, (0o100644 << 16) >>> 0);
		writeUInt32LE(central, 42, localSize);
		central.set(spec.rawName, 46);
		central.set(extra, 46 + spec.rawName.byteLength);
		centralParts.push(central);

		localSize += local.byteLength + spec.payload.byteLength;
		centralSize += central.byteLength;
	}

	const eocd = new Uint8Array(22);
	writeUInt32LE(eocd, 0, 0x06054b50);
	writeUInt16LE(eocd, 8, specs.length);
	writeUInt16LE(eocd, 10, specs.length);
	writeUInt32LE(eocd, 12, centralSize);
	writeUInt32LE(eocd, 16, localSize);

	const out = new Uint8Array(localSize + centralSize + eocd.byteLength);
	let offset = 0;
	for (const part of [...localParts, ...centralParts, eocd]) {
		out.set(part, offset);
		offset += part.byteLength;
	}
	return out;
}

function buildUnicodePathExtra(rawName: Uint8Array, unicodePath: string, crcOverride?: number): Uint8Array {
	const nameUtf8 = ENCODER.encode(unicodePath);
	const dataLength = 5 + nameUtf8.byteLength;
	const extra = new Uint8Array(4 + dataLength);
	writeUInt16LE(extra, 0, 0x7075);
	writeUInt16LE(extra, 2, dataLength);
	extra[4] = 1;
	writeUInt32LE(extra, 5, crcOverride ?? crc32(rawName));
	extra.set(nameUtf8, 9);
	return extra;
}

describe("ZIP filename encoding precedence and fallback", () => {
	test("prefers valid 0x7075 Unicode Path extra field over UTF-8 flag and legacy bytes", async () => {
		const rawName = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2e, 0x74, 0x78, 0x74]); // GBK "中文.txt"
		const archive = buildRawZip([
			{
				rawName,
				flags: 0x0800,
				centralExtra: buildUnicodePathExtra(rawName, "优先路径/来自7075.txt"),
				payload: ENCODER.encode("from-7075"),
			},
		]);
		const entries = await readZip(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["优先路径/来自7075.txt"]);
		expect(DECODER.decode(await readMember(findEntry(entries, "优先路径/来自7075.txt")))).toBe("from-7075");
	});

	test("honors UTF-8 flag (bit 11) when 0x7075 is absent or has mismatched CRC", async () => {
		const utf8Name = ENCODER.encode("目录/标记UTF8.txt");
		const archive = buildRawZip([
			{
				rawName: utf8Name,
				flags: 0x0800,
				centralExtra: buildUnicodePathExtra(utf8Name, "ignored/wrong-crc.txt", 0xdeadbeef),
				payload: ENCODER.encode("flagged-utf8"),
			},
		]);
		const entries = await readZip(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["目录/标记UTF8.txt"]);
		expect(DECODER.decode(await readMember(findEntry(entries, "目录/标记UTF8.txt")))).toBe("flagged-utf8");
	});

	test("decodes unmarked non-ASCII UTF-8 filenames before GB18030 fallback", async () => {
		const utf8Name = ENCODER.encode("未标记/报告.txt");
		const archive = buildRawZip([
			{
				rawName: utf8Name,
				flags: 0,
				payload: ENCODER.encode("unmarked-utf8"),
			},
		]);
		const entries = await readZip(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["未标记/报告.txt"]);
		expect(DECODER.decode(await readMember(findEntry(entries, "未标记/报告.txt")))).toBe("unmarked-utf8");
	});

	test("decodes unmarked GBK and GB18030 Chinese filenames via GB18030 fallback", async () => {
		// GBK bytes for "中文目录/照片.jpg"
		const gbkName = new Uint8Array([
			0xd6, 0xd0, 0xce, 0xc4, 0xc4, 0xbf, 0xc2, 0xbc, 0x2f, 0xd5, 0xd5, 0xc6, 0xac, 0x2e, 0x6a, 0x70, 0x67,
		]);
		// 4-byte GB18030 sequence for U+20087 ("𠂇") followed by ".txt"
		const gb18030FourByteName = new Uint8Array([0x95, 0x32, 0x90, 0x31, 0x2e, 0x74, 0x78, 0x74]);
		const archive = buildRawZip([
			{
				rawName: gbkName,
				flags: 0,
				payload: ENCODER.encode("gbk-payload"),
			},
			{
				rawName: gb18030FourByteName,
				flags: 0,
				payload: ENCODER.encode("gb18030-payload"),
			},
		]);
		const entries = await readZip(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["中文目录/照片.jpg", "𠂇.txt"]);
		expect(DECODER.decode(await readMember(findEntry(entries, "中文目录/照片.jpg")))).toBe("gbk-payload");
		expect(DECODER.decode(await readMember(findEntry(entries, "𠂇.txt")))).toBe("gb18030-payload");
	});

	test("falls back to windows-1252 when unmarked bytes are invalid UTF-8 and invalid GB18030", async () => {
		// "café.txt" in windows-1252 (0xe9 0x2e is invalid in both UTF-8 and GB18030)
		const win1252Name = new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]);
		const archive = buildRawZip([
			{
				rawName: win1252Name,
				flags: 0,
				payload: ENCODER.encode("win1252-payload"),
			},
		]);
		const entries = await readZip(memoryByteSource(archive), { limits: DEFAULT_ARCHIVE_LIMITS });
		expect(entries.map(entry => entry.path)).toEqual(["café.txt"]);
		expect(DECODER.decode(await readMember(findEntry(entries, "café.txt")))).toBe("win1252-payload");
	});
});
