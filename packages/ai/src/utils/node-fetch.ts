import { resolveExtraCa, withExtraCaInit } from "@oh-my-pi/pi-utils/tls-fetch";
import { Agent, FormData as UndiciFormData, ProxyAgent, fetch as undiciFetch, type Dispatcher } from "undici/index.js";
import type { ConnectionOptions } from "node:tls";
import type { FetchImpl } from "../types";
import { getProxyAccountKey, getProxyForUrl, isStrictProxyMode, ProxyStrictError } from "./proxy";

const MAX_DISPATCHERS = 128;

interface CachedDispatcher {
	dispatcher: Dispatcher;
	accountKey: string;
}

const dispatchers = new Map<string, CachedDispatcher>();
const host = globalThis as unknown as { Bun?: unknown };
const nativeFetch = globalThis.fetch;
type ExtendedInit = RequestInit & {
	proxy?: string;
	accountKey?: string;
	strictProxy?: boolean;
	tls?: ConnectionOptions & { serverName?: string };
	timeout?: number | false;
	unix?: string;
	dispatcher?: Dispatcher;
};

function closeDispatcherQuietly(dispatcher: Dispatcher): void {
	try {
		void dispatcher.close().catch(() => undefined);
	} catch {
		// Ignore close failures on already-closed dispatchers.
	}
}

/** Close and remove cached undici dispatchers for one account (or all accounts when omitted). */
export function evictProxyDispatchers(accountKey?: string): void {
	for (const [key, entry] of Array.from(dispatchers.entries())) {
		if (accountKey === undefined || entry.accountKey === accountKey) {
			dispatchers.delete(key);
			closeDispatcherQuietly(entry.dispatcher);
		}
	}
}

/** Translate Bun's wire-affecting fetch extensions into real per-account undici dispatchers. */
export function portableFetch(base: FetchImpl = nativeFetch): FetchImpl {
	if (base !== nativeFetch) return base;
	return async (input, init) => {
		const extraCa = resolveExtraCa();
		const options = (extraCa ? withExtraCaInit(init, extraCa) : init) as ExtendedInit | undefined;
		const effectiveAccountKey = options?.accountKey ?? getProxyAccountKey() ?? "";
		const strict = options?.strictProxy ?? isStrictProxyMode();
		let url: URL;
		try {
			url = new URL(input instanceof Request ? input.url : input.toString());
		} catch (error) {
			if (strict) {
				throw new ProxyStrictError(
					`Strict proxy mode refused request with invalid URL: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
			throw error;
		}
		const proxy = options?.unix
			? ""
			: (options?.proxy ?? getProxyForUrl(undefined, url, effectiveAccountKey || undefined) ?? "");
		// Bun's native proxy pool is shared. Account-scoped fetches must use the dispatcher below.
		// Direct fetch also needs a dispatcher to bypass Bun's ambient proxy configuration.
		if (host.Bun && (options?.unix || (proxy && !effectiveAccountKey))) {
			return base(input, { ...options, proxy } as RequestInit);
		}
		const tls = options?.tls;
		const key = JSON.stringify([effectiveAccountKey, proxy, tls, options?.unix, options?.timeout]);
		let cached = dispatchers.get(key);
		if (cached) {
			// Refresh LRU position.
			dispatchers.delete(key);
			dispatchers.set(key, cached);
		} else {
			const connect = {
				...tls,
				...(tls?.serverName ? { servername: tls.serverName } : {}),
				...(options?.unix ? { socketPath: options.unix } : {}),
				// Isolate TLS session tickets across accounts even when sharing one ISP proxy or direct VPN egress.
				...(effectiveAccountKey ? { maxCachedSessions: 0 } : {}),
			};
			const timeout = options?.timeout === false ? 0 : options?.timeout;
			const common = { connect, headersTimeout: timeout ?? 0, bodyTimeout: timeout ?? 0 };
			let dispatcher: Dispatcher;
			try {
				dispatcher = proxy
					? new ProxyAgent({
							uri: proxy,
							requestTls: connect,
							proxyTls: effectiveAccountKey ? { ...tls, maxCachedSessions: 0 } : tls,
							headersTimeout: timeout ?? 0,
							bodyTimeout: timeout ?? 0,
						})
					: new Agent(common);
			} catch (error) {
				if (proxy && strict) {
					throw new ProxyStrictError(
						`Strict proxy mode failed to initialize proxy dispatcher: ${error instanceof Error ? error.message : String(error)}`,
						{ cause: error },
					);
				}
				throw error;
			}
			cached = { dispatcher, accountKey: effectiveAccountKey };
			dispatchers.set(key, cached);
			while (dispatchers.size > MAX_DISPATCHERS) {
				const oldestKey = dispatchers.keys().next().value;
				if (oldestKey === undefined) break;
				const oldest = dispatchers.get(oldestKey);
				dispatchers.delete(oldestKey);
				if (oldest) closeDispatcherQuietly(oldest.dispatcher);
			}
		}
		const {
			proxy: _proxy,
			accountKey: _accountKey,
			strictProxy: _strictProxy,
			tls: _tls,
			timeout: _timeout,
			unix: _unix,
			...standard
		} = options ?? {};
		const request = {
			...(input instanceof Request
				? { method: input.method, headers: input.headers, body: input.body, signal: input.signal }
				: {}),
			...standard,
			dispatcher: cached.dispatcher,
			duplex: "half",
		} as Parameters<typeof undiciFetch>[1];
		// The host's FormData has a different brand from bundled undici's. Passing
		// it through directly sends "[object FormData]" as text/plain instead.
		if (request?.body instanceof FormData && !(request.body instanceof UndiciFormData)) {
			const form = new UndiciFormData();
			request.body.forEach((value, name) => form.append(name, value));
			request.body = form;
		}
		const response = await undiciFetch(input instanceof Request ? input.url : input.toString(), request);
		// undici's web types are structurally identical to the host DOM response.
		return response as unknown as Response;
	};
}
