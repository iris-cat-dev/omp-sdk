import { afterEach, describe, expect, it, vi } from "bun:test";
import { ConfigurationError } from "@oh-my-pi/pi-ai/error";
import {
	BROKER_CALLBACK_PORT_ENV,
	createOAuthCodeLogin,
	resolveCallbackOptions,
} from "@oh-my-pi/pi-ai/registry/engine/oauth-code";
import { OAuthCallbackFlow } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";

/**
 * Minimal callback flow we can drive without a real authorization server.
 * `generateAuthUrl` is never expected to run in the strict-port tests —
 * `#startCallbackServer` must throw before `login()` can reach it — so a stray
 * invocation surfaces as a counter bump the test asserts on.
 */
class TestCallbackFlow extends OAuthCallbackFlow {
	authUrlCalls = 0;
	lastRedirectUri?: string;

	async generateAuthUrl(_state: string, redirectUri: string): Promise<{ url: string }> {
		this.authUrlCalls += 1;
		this.lastRedirectUri = redirectUri;
		return { url: `${redirectUri}?started=1` };
	}

	async exchangeToken(code: string, _state: string, _redirectUri: string): Promise<OAuthCredentials> {
		return { access: `access-${code}`, refresh: "refresh", expires: Date.now() + 60_000 };
	}
}

/**
 * Bind a real loopback port so the next `Bun.serve({ port })` against the
 * same port fails with EADDRINUSE. Occupies `127.0.0.1` explicitly — the
 * interface callback flows bind for `localhost` — because macOS lets a
 * specific-address bind coexist with a wildcard one. Returns the bound port
 * plus a `release` callback for teardown.
 */
function occupyLoopbackPort(): { port: number; release: () => void } {
	const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("blocker") });
	const port = server.port;
	if (typeof port !== "number") {
		server.stop(true);
		throw new Error("Bun.serve({ port: 0 }) did not assign a numeric port");
	}
	return { port, release: () => server.stop(true) };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow port fallback policy", () => {
	it("falls back to a random port by default so historical AI-provider flows keep working", async () => {
		const blocker = occupyLoopbackPort();
		const progress: string[] = [];
		const controller = new AbortController();
		const flow = new TestCallbackFlow(
			{
				onAuth: () => controller.abort(new Error("redirect URI observed")),
				onProgress: msg => progress.push(msg),
				signal: controller.signal,
			},
			{ preferredPort: blocker.port },
		);

		try {
			await expect(flow.login()).rejects.toThrow(); // aborted while waiting for the browser callback
			const fallbackNotice = progress.find(msg => msg.startsWith(`Preferred port ${blocker.port} unavailable`));
			expect(fallbackNotice).toBeDefined();
			// Notice carries a different (random) port, never the blocked one.
			expect(fallbackNotice).not.toContain(`using port ${blocker.port}`);
			// generateAuthUrl ran with the random-port redirect URI — that's the
			// silent fallback behavior that MCP flows now opt out of.
			expect(flow.authUrlCalls).toBe(1);
			expect(flow.lastRedirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
			expect(flow.lastRedirectUri).not.toContain(`:${blocker.port}/`);
		} finally {
			blocker.release();
		}
	});

	it("throws a ConfigurationError when allowPortFallback is false", async () => {
		const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(() => {
			throw new Error("EADDRINUSE");
		});

		const flow = new TestCallbackFlow(
			{
				onAuth: () => {},
				signal: AbortSignal.timeout(1_000),
			},
			{ preferredPort: 14581, allowPortFallback: false },
		);

		await expect(flow.login()).rejects.toThrow(ConfigurationError);
		await expect(flow.login()).rejects.toThrow(
			/OAuth callback port 14581 is in use\. The OAuth provider validates redirect URIs/,
		);
		// Fallback to port 0 must never be attempted: every serve call uses the preferred port.
		const portArgs = serveSpy.mock.calls.map(([opts]) => opts.port);
		expect(portArgs.every(port => port === 14581)).toBe(true);
		// generateAuthUrl never runs: the error fires before login() opens the browser.
		expect(flow.authUrlCalls).toBe(0);
	});

	it("preserves redirectUri-strict behavior with the updated error message", async () => {
		vi.spyOn(Bun, "serve").mockImplementation(() => {
			throw new Error("EADDRINUSE");
		});

		const flow = new TestCallbackFlow(
			{
				onAuth: () => {},
				signal: AbortSignal.timeout(1_000),
			},
			{
				preferredPort: 14582,
				redirectUri: "http://localhost:14582/callback",
			},
		);

		// redirectUri takes precedence over allowPortFallback in the error
		// message so users learn exactly which configuration knob is forcing
		// the strict port match.
		await expect(flow.login()).rejects.toThrow(
			/oauth\.redirectUri \(http:\/\/localhost:14582\/callback\) requires this exact port/,
		);
	});

	it.each([false, true])("uses the exact redirect throughout Codex login (preferred port busy: %s)", async busy => {
		const primary = occupyLoopbackPort();
		const spare = occupyLoopbackPort();
		spare.release();
		if (!busy) primary.release();
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]);
		const port = busy ? spare.port : primary.port;
		const redirectUri = `http://localhost:${port}/auth/callback`;
		let checkCallback: Promise<void> | undefined;
		const policy = authPolicyFor("openai-codex");
		const rule = policy?.login;
		if (!policy || rule?.kind !== "oauth-code") {
			if (busy) primary.release();
			throw new Error("Missing Codex OAuth code rule");
		}
		const accessToken = `header.${Buffer.from(
			JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture-account" } }),
		).toString("base64url")}.signature`;
		const tokenFetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
			const body = new URLSearchParams(String(init?.body));
			expect(body.get("redirect_uri")).toBe(redirectUri);
			expect(body.get("code")).toBe("valid-code");
			return Response.json({ access_token: accessToken, refresh_token: "refresh", expires_in: 3600 });
		});
		try {
			expect(rule.callback.fallbackPort).toBe(1457);
			const login = createOAuthCodeLogin(
				{
					...rule,
					callback: {
						...rule.callback,
						port: primary.port,
						fallbackPort: spare.port,
						redirectUri: { value: `http://localhost:${primary.port}/auth/callback` },
					},
				},
				policy,
			)({
				signal,
				fetch: tokenFetch,
				onAuth: info => {
					checkCallback = (async () => {
						const auth = new URL(info.url);
						expect(auth.searchParams.get("redirect_uri")).toBe(redirectUri);
						expect(info.launchUrl).toBe(`http://localhost:${port}/launch`);
						const target = new URL(redirectUri);
						target.hostname = "127.0.0.1";
						target.searchParams.set("code", "invalid-code");
						target.searchParams.set("state", "wrong-state");
						expect((await fetch(target, { signal })).status).toBe(500);
						expect(tokenFetch).not.toHaveBeenCalled();
						const state = auth.searchParams.get("state");
						if (!state) throw new Error("Missing OAuth state");
						target.searchParams.set("code", "valid-code");
						target.searchParams.set("state", state);
						expect((await fetch(target, { signal })).status).toBe(200);
					})().catch(error => controller.abort(error));
				},
			});
			await expect(login).resolves.toMatchObject({ access: accessToken, accountId: "fixture-account" });
			await checkCallback;
			expect(controller.signal.aborted).toBe(false);
			expect(tokenFetch).toHaveBeenCalledTimes(1);
		} finally {
			controller.abort("fixture cleanup");
			await checkCallback;
			if (busy) primary.release();
		}
	});

	it.each([
		["both registered ports busy", "EADDRINUSE", "EADDRINUSE", [1455, 1457], /ports 1455 and 1457 are in use/],
		["primary fails for a reason other than a collision", "EACCES", "", [1455], /EACCES/],
		["registered fallback has a non-collision failure", "EADDRINUSE", "EACCES", [1455, 1457], /EACCES/],
	] as const)("does not open the browser when %s", async (_label, primary, fallback, ports, error) => {
		const serveSpy = vi.spyOn(Bun, "serve").mockImplementation(({ port }) => {
			const code = port === 1455 ? primary : fallback;
			throw Object.assign(new Error(code), { code });
		});
		const flow = new TestCallbackFlow(
			{ onAuth: () => {}, signal: AbortSignal.timeout(1_000) },
			{
				preferredPort: 1455,
				fallbackPort: 1457,
				callbackPath: "/auth/callback",
				redirectUri: "http://localhost:1455/auth/callback",
				allowPortFallback: false,
			},
		);
		await expect(flow.login()).rejects.toThrow(error);
		expect(serveSpy.mock.calls.map(([opts]) => opts.port)).toEqual([...ports]);
		expect(flow.authUrlCalls).toBe(0);
	});

	it("does not switch ports for a Codex login forwarded over SSH", async () => {
		const rule = authPolicyFor("openai-codex")?.login;
		if (rule?.kind !== "oauth-code") throw new Error("Missing Codex OAuth code rule");
		const previous = process.env[BROKER_CALLBACK_PORT_ENV];
		process.env[BROKER_CALLBACK_PORT_ENV] = "1455";
		try {
			const options = await resolveCallbackOptions(rule.callback, "openai-codex");
			expect(options.preferredPort).toBe(1455);
			expect(options.redirectUri).toBe("http://localhost:1455/auth/callback");
			expect(options.fallbackPort).toBeUndefined();
			expect(options.allowPortFallback).toBe(false);
		} finally {
			if (previous === undefined) delete process.env[BROKER_CALLBACK_PORT_ENV];
			else process.env[BROKER_CALLBACK_PORT_ENV] = previous;
		}
	});
});
