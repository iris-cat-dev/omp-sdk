import { describe, expect, it, vi } from "bun:test";
import { withModelDiscoveryTimeout } from "@oh-my-pi/pi-coding-agent/config/model-provider-discovery";

describe("withModelDiscoveryTimeout", () => {
	it("settles a pending discovery through its abort signal on timeout", async () => {
		let runSettledByAbort = false;
		await expect(
			withModelDiscoveryTimeout(15, signal => {
				const { promise, reject } = Promise.withResolvers<string>();
				signal.addEventListener(
					"abort",
					() => {
						runSettledByAbort = true;
						reject(signal.reason);
					},
					{ once: true },
				);
				return promise;
			}),
		).rejects.toThrow("model discovery timed out after 15ms");
		expect(runSettledByAbort).toBe(true);
	});

	it("clears the deadline when discovery finishes before timeout", async () => {
		vi.useFakeTimers();
		try {
			let captured: AbortSignal | undefined;
			const result = await withModelDiscoveryTimeout(15, async signal => {
				captured = signal;
				return "finished";
			});

			expect(result).toBe("finished");
			vi.advanceTimersByTime(30);
			expect(captured?.aborted).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});
});
