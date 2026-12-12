import { expect, it, spyOn } from "bun:test";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { APP_NAME } from "@oh-my-pi/pi-utils";

it("pins the Codex OAuth callback to the one port forwarded by auth-broker login --via", async () => {
	const write = spyOn(process.stdout, "write").mockReturnValue(true);
	try {
		await runAuthBrokerCommand({
			action: "login",
			flags: { provider: "openai-codex", via: "user@example.test", dryRun: true },
		});
		expect(write).toHaveBeenCalledWith(
			`ssh -L 1455:127.0.0.1:1455 -o ExitOnForwardFailure=yes user@example.test 'env OMP_AUTH_BROKER_CALLBACK_PORT=1455 ${APP_NAME} auth-broker login openai-codex'\n`,
		);
	} finally {
		write.mockRestore();
	}
});
