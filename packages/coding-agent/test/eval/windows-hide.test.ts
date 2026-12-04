import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import * as util from "node:util";
import {
	patchBunSpawnWindowsHide,
	patchChildProcessWindowsHide,
	withDefaultWindowsHide,
	type PatchableBunSpawn,
	type PatchableChildProcess,
} from "../../src/eval/js/shared/hide-child-windows";

interface RecordedCall {
	method: string;
	args: unknown[];
}

function createFakeChildProcess(): { cp: PatchableChildProcess; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const record = (method: string) => {
		const fn = (...args: unknown[]) => {
			calls.push({ method, args });
			return { method, args };
		};
		return fn;
	};
	const exec = record("exec") as PatchableChildProcess["exec"];
	Object.defineProperty(exec, util.promisify.custom, {
		value: (...args: unknown[]) => {
			calls.push({ method: "exec.promisify", args });
			return Promise.resolve({ stdout: "ok", stderr: "" });
		},
		configurable: true,
	});
	const execFile = record("execFile") as PatchableChildProcess["execFile"];
	Object.defineProperty(execFile, util.promisify.custom, {
		value: (...args: unknown[]) => {
			calls.push({ method: "execFile.promisify", args });
			return Promise.resolve({ stdout: "ok", stderr: "" });
		},
		configurable: true,
	});
	return {
		calls,
		cp: {
			spawn: record("spawn"),
			spawnSync: record("spawnSync"),
			exec,
			execSync: record("execSync"),
			execFile,
			execFileSync: record("execFileSync"),
			fork: record("fork"),
		},
	};
}

describe("withDefaultWindowsHide", () => {
	it("defaults omitted or null options to windowsHide: true without mutating caller input", () => {
		expect(withDefaultWindowsHide(undefined)).toEqual({ windowsHide: true });
		expect(withDefaultWindowsHide(null)).toEqual({ windowsHide: true });
		const original = Object.freeze({ cwd: "/repo" });
		expect(withDefaultWindowsHide(original)).toEqual({ cwd: "/repo", windowsHide: true });
		expect(original).toEqual({ cwd: "/repo" });
	});

	it("preserves explicit windowsHide values and passes non-object invalid inputs through unchanged", () => {
		const explicitFalse = { cwd: "/repo", windowsHide: false };
		expect(withDefaultWindowsHide(explicitFalse)).toBe(explicitFalse);
		const explicitTrue = { windowsHide: true };
		expect(withDefaultWindowsHide(explicitTrue)).toBe(explicitTrue);
		expect(withDefaultWindowsHide(123)).toBe(123);
	});
});

describe("patchChildProcessWindowsHide", () => {
	it("injects windowsHide: true across all child_process overloads without losing args, options, or callbacks", async () => {
		const { cp, calls } = createFakeChildProcess();
		let syncCount = 0;
		patchChildProcessWindowsHide(cp, () => {
			syncCount += 1;
		});
		// Idempotent: second call must not double-wrap or re-sync.
		patchChildProcessWindowsHide(cp, () => {
			syncCount += 1;
		});
		expect(syncCount).toBe(1);

		const cb = () => {};

		cp.spawn("git");
		cp.spawn("git", ["status"]);
		cp.spawn("git", ["status"], { cwd: "/repo" });
		cp.spawn("git", undefined, { cwd: "/repo" });
		cp.spawn("git", { cwd: "/repo" });
		cp.spawn("git", ["status"], { windowsHide: false });

		cp.spawnSync("git", ["diff"]);
		cp.execFileSync("git", undefined, { encoding: "utf8" });
		cp.fork("./worker.js");
		cp.fork("./worker.js", ["--flag"], { silent: true });

		cp.exec("git status");
		cp.exec("git status", cb);
		cp.exec("git status", { cwd: "/repo" }, cb);
		cp.exec("git status", { windowsHide: false }, cb);
		cp.execSync("git status");
		cp.execSync("git status", { encoding: "utf8" });

		cp.execFile("git");
		cp.execFile("git", cb);
		cp.execFile("git", ["status"], cb);
		cp.execFile("git", ["status"], { cwd: "/repo" }, cb);
		cp.execFile("git", undefined, cb);
		cp.execFile("git", undefined, { cwd: "/repo" }, cb);
		cp.execFile("git", { cwd: "/repo" }, cb);

		const execAsync = util.promisify(cp.exec) as (...args: unknown[]) => Promise<unknown>;
		const execFileAsync = util.promisify(cp.execFile) as (...args: unknown[]) => Promise<unknown>;
		await execAsync("git status");
		await execAsync("git status", { cwd: "/repo" });
		await execFileAsync("git", ["status"]);
		await execFileAsync("git", { cwd: "/repo" });

		expect(calls).toEqual([
			{ method: "spawn", args: ["git", { windowsHide: true }] },
			{ method: "spawn", args: ["git", ["status"], { windowsHide: true }] },
			{ method: "spawn", args: ["git", ["status"], { cwd: "/repo", windowsHide: true }] },
			{ method: "spawn", args: ["git", undefined, { cwd: "/repo", windowsHide: true }] },
			{ method: "spawn", args: ["git", { cwd: "/repo", windowsHide: true }] },
			{ method: "spawn", args: ["git", ["status"], { windowsHide: false }] },
			{ method: "spawnSync", args: ["git", ["diff"], { windowsHide: true }] },
			{ method: "execFileSync", args: ["git", undefined, { encoding: "utf8", windowsHide: true }] },
			{ method: "fork", args: ["./worker.js", { windowsHide: true }] },
			{ method: "fork", args: ["./worker.js", ["--flag"], { silent: true, windowsHide: true }] },
			{ method: "exec", args: ["git status", { windowsHide: true }] },
			{ method: "exec", args: ["git status", { windowsHide: true }, cb] },
			{ method: "exec", args: ["git status", { cwd: "/repo", windowsHide: true }, cb] },
			{ method: "exec", args: ["git status", { windowsHide: false }, cb] },
			{ method: "execSync", args: ["git status", { windowsHide: true }] },
			{ method: "execSync", args: ["git status", { encoding: "utf8", windowsHide: true }] },
			{ method: "execFile", args: ["git", { windowsHide: true }] },
			{ method: "execFile", args: ["git", { windowsHide: true }, cb] },
			{ method: "execFile", args: ["git", ["status"], { windowsHide: true }, cb] },
			{ method: "execFile", args: ["git", ["status"], { cwd: "/repo", windowsHide: true }, cb] },
			{ method: "execFile", args: ["git", undefined, { windowsHide: true }, cb] },
			{ method: "execFile", args: ["git", undefined, { cwd: "/repo", windowsHide: true }, cb] },
			{ method: "execFile", args: ["git", { cwd: "/repo", windowsHide: true }, cb] },
			{ method: "exec.promisify", args: ["git status", { windowsHide: true }] },
			{ method: "exec.promisify", args: ["git status", { cwd: "/repo", windowsHide: true }] },
			{ method: "execFile.promisify", args: ["git", ["status"], { windowsHide: true }] },
			{ method: "execFile.promisify", args: ["git", { cwd: "/repo", windowsHide: true }] },
		]);
	});
});

describe("patchBunSpawnWindowsHide", () => {
	it("defaults windowsHide: true for array and object Bun.spawn/spawnSync forms while keeping explicit false", () => {
		const calls: RecordedCall[] = [];
		const fakeBun: PatchableBunSpawn = {
			spawn: (...args) => calls.push({ method: "spawn", args }),
			spawnSync: (...args) => calls.push({ method: "spawnSync", args }),
		};
		patchBunSpawnWindowsHide(fakeBun);
		patchBunSpawnWindowsHide(fakeBun);

		fakeBun.spawn(["git", "status"]);
		fakeBun.spawn(["git", "status"], { cwd: "/repo" });
		fakeBun.spawn(["git", "status"], { windowsHide: false });
		fakeBun.spawn({ cmd: ["git", "status"] });
		fakeBun.spawnSync({ cmd: ["git", "status"], windowsHide: false });
		fakeBun.spawnSync(["git", "diff"]);

		expect(calls).toEqual([
			{ method: "spawn", args: [["git", "status"], { windowsHide: true }] },
			{ method: "spawn", args: [["git", "status"], { cwd: "/repo", windowsHide: true }] },
			{ method: "spawn", args: [["git", "status"], { windowsHide: false }] },
			{ method: "spawn", args: [{ cmd: ["git", "status"], windowsHide: true }] },
			{ method: "spawnSync", args: [{ cmd: ["git", "status"], windowsHide: false }] },
			{ method: "spawnSync", args: [["git", "diff"], { windowsHide: true }] },
		]);
	});
});

const node = Bun.which("node");
const nodeVersion = node
	? Bun.spawnSync([node, "--version"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		}).stdout.toString()
	: "";

it.skipIf(!node || Number(/^v(\d+)/.exec(nodeVersion)?.[1] ?? 0) < 24)(
	"propagates windowsHide: true through real Node ESM named imports, CJS require, and util.promisify",
	() => {
		const moduleUrl = new URL("../../src/eval/js/shared/hide-child-windows.ts", import.meta.url).href;
		const script = `
import childProcess, {
	ChildProcess,
	exec,
	execFile,
	execFileSync,
	execSync,
	spawn,
	spawnSync,
} from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import * as util from "node:util";
import { installEvalWindowsHide } from ${JSON.stringify(moduleUrl)};

const observed = [];
const origProtoSpawn = ChildProcess.prototype.spawn;
ChildProcess.prototype.spawn = function(options) {
	observed.push({ kind: "async", windowsHide: options.windowsHide });
	return origProtoSpawn.call(this, options);
};
const origSpawnSync = childProcess.spawnSync;
childProcess.spawnSync = function(cmd, args, options) {
	const opts = Array.isArray(args) || args === undefined ? options : args;
	observed.push({ kind: "sync", windowsHide: opts?.windowsHide });
	return origSpawnSync.apply(this, arguments);
};

installEvalWindowsHide("win32");

const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
await once(child, "close");
const execDone = Promise.withResolvers();
exec(JSON.stringify(process.execPath) + " -e 0", err => err ? execDone.reject(err) : execDone.resolve(undefined));
await execDone.promise;
const execFileDone = Promise.withResolvers();
execFile(process.execPath, ["-e", "0"], err => err ? execFileDone.reject(err) : execFileDone.resolve(undefined));
await execFileDone.promise;
await util.promisify(exec)(JSON.stringify(process.execPath) + " -e 0");
await util.promisify(execFile)(process.execPath, ["-e", "0"]);
spawnSync(process.execPath, ["-e", "0"]);
const req = createRequire(import.meta.url);
req("node:child_process").spawnSync(process.execPath, ["-e", "0"]);
const explicitFalse = spawn(process.execPath, ["-e", "0"], { windowsHide: false });
await once(explicitFalse, "close");
execFileSync(process.execPath, ["-e", "0"]);
execSync(JSON.stringify(process.execPath) + " -e 0");

console.log(JSON.stringify(observed));
`;
		const result = Bun.spawnSync([node!, "--input-type=module", "-e", script], {
			cwd: path.resolve(import.meta.dir, "../.."),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: true,
		});
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const observed = JSON.parse(result.stdout.toString()) as Array<{ kind: string; windowsHide: boolean }>;
		expect(observed).toEqual([
			{ kind: "async", windowsHide: true }, // ESM spawn
			{ kind: "async", windowsHide: true }, // ESM exec
			{ kind: "async", windowsHide: true }, // ESM execFile
			{ kind: "async", windowsHide: true }, // promisify(exec)
			{ kind: "async", windowsHide: true }, // promisify(execFile)
			{ kind: "sync", windowsHide: true }, // ESM spawnSync
			{ kind: "sync", windowsHide: true }, // CJS require spawnSync
			{ kind: "async", windowsHide: false }, // explicit windowsHide: false preserved
		]);
	},
);
