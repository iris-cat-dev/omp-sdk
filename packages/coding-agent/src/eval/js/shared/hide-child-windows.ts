import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import * as util from "node:util";

type AnyFunction = (...args: unknown[]) => unknown;
type CustomPromisifyFunction = AnyFunction & {
	[util.promisify.custom]?: AnyFunction;
};

export interface PatchableChildProcess {
	spawn: AnyFunction;
	spawnSync: AnyFunction;
	exec: CustomPromisifyFunction;
	execSync: AnyFunction;
	execFile: CustomPromisifyFunction;
	execFileSync: AnyFunction;
	fork: AnyFunction;
}

export interface PatchableBunSpawn {
	spawn: AnyFunction;
	spawnSync: AnyFunction;
}

const PATCHED_MODULES = new WeakSet<object>();
let evalWindowsHideInstalled = false;

/**
 * Default `windowsHide: true` on a child_process / Bun.spawn options object
 * without mutating the caller's object or overriding an explicit `false`.
 */
export function withDefaultWindowsHide(options: unknown): unknown {
	if (options === undefined || options === null) return { windowsHide: true };
	if (typeof options !== "object") return options;
	if ("windowsHide" in options && options.windowsHide !== undefined) {
		return options;
	}
	return { ...options, windowsHide: true };
}

function wrapCommandArgsOptions(fn: AnyFunction): AnyFunction {
	return function wrappedCommandArgsOptions(this: unknown, command: unknown, ...rest: unknown[]): unknown {
		if (rest.length === 0) {
			return fn.call(this, command, { windowsHide: true });
		}
		const first = rest[0];
		if (Array.isArray(first) || first === undefined || first === null) {
			return fn.call(this, command, first, withDefaultWindowsHide(rest[1]), ...rest.slice(2));
		}
		return fn.call(this, command, withDefaultWindowsHide(first), ...rest.slice(1));
	};
}

function wrapExecSync(fn: AnyFunction): AnyFunction {
	return function wrappedExecSync(this: unknown, command: unknown, options?: unknown, ...tail: unknown[]): unknown {
		return fn.call(this, command, withDefaultWindowsHide(options), ...tail);
	};
}

function wrapExec(fn: CustomPromisifyFunction): CustomPromisifyFunction {
	const wrapped: CustomPromisifyFunction = function wrappedExec(
		this: unknown,
		command: unknown,
		...rest: unknown[]
	): unknown {
		if (rest.length === 0) {
			return fn.call(this, command, { windowsHide: true });
		}
		const first = rest[0];
		if (typeof first === "function") {
			return fn.call(this, command, { windowsHide: true }, first, ...rest.slice(1));
		}
		return fn.call(this, command, withDefaultWindowsHide(first), ...rest.slice(1));
	};
	const customPromisify = fn[util.promisify.custom];
	if (typeof customPromisify === "function") {
		Object.defineProperty(wrapped, util.promisify.custom, {
			value(this: unknown, command: unknown, options?: unknown, ...tail: unknown[]): unknown {
				return customPromisify.call(this, command, withDefaultWindowsHide(options), ...tail);
			},
			configurable: true,
			writable: true,
		});
	}
	return wrapped;
}

function wrapExecFile(fn: CustomPromisifyFunction): CustomPromisifyFunction {
	const wrapped: CustomPromisifyFunction = function wrappedExecFile(
		this: unknown,
		file: unknown,
		...rest: unknown[]
	): unknown {
		if (rest.length === 0) {
			return fn.call(this, file, { windowsHide: true });
		}
		const first = rest[0];
		if (typeof first === "function") {
			return fn.call(this, file, { windowsHide: true }, first, ...rest.slice(1));
		}
		if (Array.isArray(first) || first === undefined || first === null) {
			const second = rest[1];
			if (typeof second === "function") {
				return fn.call(this, file, first, { windowsHide: true }, second, ...rest.slice(2));
			}
			return fn.call(this, file, first, withDefaultWindowsHide(second), ...rest.slice(2));
		}
		return fn.call(this, file, withDefaultWindowsHide(first), ...rest.slice(1));
	};
	const customPromisify = fn[util.promisify.custom];
	if (typeof customPromisify === "function") {
		Object.defineProperty(wrapped, util.promisify.custom, {
			value(this: unknown, file: unknown, ...rest: unknown[]): unknown {
				if (rest.length === 0) {
					return customPromisify.call(this, file, { windowsHide: true });
				}
				const first = rest[0];
				if (Array.isArray(first) || first === undefined || first === null) {
					return customPromisify.call(this, file, first, withDefaultWindowsHide(rest[1]), ...rest.slice(2));
				}
				return customPromisify.call(this, file, withDefaultWindowsHide(first), ...rest.slice(1));
			},
			configurable: true,
			writable: true,
		});
	}
	return wrapped;
}

function wrapBunSpawn(fn: AnyFunction): AnyFunction {
	return function wrappedBunSpawn(this: unknown, first: unknown, second?: unknown, ...rest: unknown[]): unknown {
		if (Array.isArray(first)) {
			return fn.call(this, first, withDefaultWindowsHide(second), ...rest);
		}
		if (first && typeof first === "object") {
			return fn.call(
				this,
				withDefaultWindowsHide(first),
				...(second === undefined && rest.length === 0 ? [] : [second, ...rest]),
			);
		}
		return fn.call(this, first, second, ...rest);
	};
}

/**
 * Patch a Node-compatible `child_process` module object so child processes
 * default to `windowsHide: true` unless the caller sets `windowsHide` explicitly.
 */
export function patchChildProcessWindowsHide(cp: PatchableChildProcess, syncEsm?: () => void): void {
	if (PATCHED_MODULES.has(cp)) return;
	PATCHED_MODULES.add(cp);
	cp.spawn = wrapCommandArgsOptions(cp.spawn);
	cp.spawnSync = wrapCommandArgsOptions(cp.spawnSync);
	cp.exec = wrapExec(cp.exec);
	cp.execSync = wrapExecSync(cp.execSync);
	cp.execFile = wrapExecFile(cp.execFile);
	cp.execFileSync = wrapCommandArgsOptions(cp.execFileSync);
	cp.fork = wrapCommandArgsOptions(cp.fork);
	syncEsm?.();
}

/**
 * Patch a Bun runtime object so `Bun.spawn` and `Bun.spawnSync` default to
 * `windowsHide: true` unless the caller sets `windowsHide` explicitly.
 */
export function patchBunSpawnWindowsHide(bunObj: PatchableBunSpawn): void {
	if (PATCHED_MODULES.has(bunObj)) return;
	PATCHED_MODULES.add(bunObj);
	bunObj.spawn = wrapBunSpawn(bunObj.spawn);
	bunObj.spawnSync = wrapBunSpawn(bunObj.spawnSync);
}

/**
 * Install default `windowsHide: true` inside an isolated Windows JS eval worker
 * or subprocess. GUI hosts like Electron (`ELECTRON_RUN_AS_NODE=1`) own no
 * console, so unhidden `child_process` calls from eval cells otherwise flash
 * visible `conhost.exe` / Windows Terminal windows on every invocation.
 */
export function installEvalWindowsHide(platform: NodeJS.Platform = process.platform): void {
	if (platform !== "win32") return;
	patchChildProcessWindowsHide(childProcess as unknown as PatchableChildProcess, syncBuiltinESMExports);
	if (typeof Bun !== "undefined") {
		patchBunSpawnWindowsHide(Bun as unknown as PatchableBunSpawn);
	}
	evalWindowsHideInstalled = true;
}

/** Whether isolated JS eval child-process hiding is active in this worker. */
export function isEvalWindowsHideInstalled(): boolean {
	return evalWindowsHideInstalled;
}

/**
 * Namespace view for dynamic `import("node:child_process")` inside Bun workers,
 * where `syncBuiltinESMExports()` does not update static/dynamic ESM wrappers.
 */
export function getPatchedChildProcessNamespace(): Record<string, unknown> {
	return {
		...childProcess,
		default: childProcess,
	};
}
