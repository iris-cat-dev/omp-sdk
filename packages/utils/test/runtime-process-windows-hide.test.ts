import { describe, expect, it } from "bun:test";
import { buildNodeShellSpawnSpec } from "../src/runtime-process";
import * as ptree from "../src/ptree";
import { runtime } from "../src/runtime";

describe("Windows console hiding defaults in runtime utilities", () => {
	it("configures NodeShell on win32 with windowsHide: true and stdin: ignore so libuv applies CREATE_NO_WINDOW", () => {
		const winSpec = buildNodeShellSpawnSpec({
			command: "git status",
			platform: "win32",
			cwd: "C:\\repo",
			env: { PATH: "C:\\Windows\\System32" },
			comSpec: "C:\\Windows\\System32\\cmd.exe",
		});
		expect(winSpec.argv).toEqual(["C:\\Windows\\System32\\cmd.exe", "/d", "/v:on", "/s", "/c", '"git status"']);
		expect(winSpec.spawnOptions).toEqual({
			cwd: "C:\\repo",
			env: { PATH: "C:\\Windows\\System32" },
			windowsHide: true,
			windowsVerbatimArguments: true,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});

		const posixSpec = buildNodeShellSpawnSpec({
			command: "git status",
			platform: "darwin",
			cwd: "/repo",
			env: { PATH: "/usr/bin" },
		});
		expect(posixSpec.argv).toEqual(["/bin/sh", "-c", "git status"]);
		expect(posixSpec.spawnOptions.windowsHide).toBe(false);
		expect(posixSpec.spawnOptions.stdin).toBe("inherit");
	});

	it("preserves ptree windowsHide: true default when callers pass windowsHide: undefined", async () => {
		const originalSpawn = runtime.spawn;
		const seenWindowsHide: Array<boolean | undefined> = [];
		runtime.spawn = ((cmd: unknown, opts?: { windowsHide?: boolean }) => {
			seenWindowsHide.push(opts?.windowsHide);
			return originalSpawn(cmd as Parameters<typeof originalSpawn>[0], opts as never);
		}) as typeof runtime.spawn;
		try {
			const resDefault = await ptree.exec([process.execPath, "-e", "process.exit(0)"], {
				windowsHide: undefined,
			});
			expect(resDefault.ok).toBe(true);
			const resExplicitFalse = await ptree.exec([process.execPath, "-e", "process.exit(0)"], {
				windowsHide: false,
			});
			expect(resExplicitFalse.ok).toBe(true);
		} finally {
			runtime.spawn = originalSpawn;
		}
		expect(seenWindowsHide).toEqual([true, false]);
	});
});
