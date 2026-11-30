import { describe, expect, it } from "bun:test";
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
});
