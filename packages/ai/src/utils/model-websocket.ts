import { resolveExtraCa } from "@oh-my-pi/pi-utils/tls-fetch";
import * as https from "node:https";
import { rootCertificates } from "node:tls";
import Ws from "ws";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { ConnectionOptions } from "node:tls";
import { getProxyAccountKey, getProxyForUrl, isStrictProxyMode, ProxyStrictError } from "./proxy";

export interface ModelWebSocket extends EventTarget {
	readonly readyState: number;
	readonly bufferedAmount: number;
	readonly url: string;
	binaryType: Ws["binaryType"] | "blob";
	onopen: ((event: Event) => void) | null;
	onmessage: ((event: MessageEvent) => void) | null;
	onerror: ((event: Event) => void) | null;
	onclose: ((event: CloseEvent) => void) | null;
	responseHeaders?: Headers;
	send(data: string | ArrayBuffer | ArrayBufferView): void | number;
	close(code?: number, reason?: string): void;
	ping(data?: string | Uint8Array): void | number;
}
export interface ModelWebSocketOptions {
	headers?: Record<string, string>;
	proxy?: string;
	tls?: ConnectionOptions;
	provider?: string;
	accountKey?: string;
	/** Use the inspectable transport when Bun's native socket does not expose upgrade headers. */
	captureResponseHeaders?: boolean;
}

const host = globalThis as unknown as { Bun?: unknown };
export function createModelWebSocket(url: string, options: ModelWebSocketOptions = {}): ModelWebSocket {
	const effectiveAccountKey = options.accountKey ?? getProxyAccountKey();
	const strict = isStrictProxyMode();
	let targetUrl: URL;
	try {
		targetUrl = new URL(url);
	} catch (error) {
		if (strict) {
			throw new ProxyStrictError(
				`Strict proxy mode refused WebSocket with invalid URL: ${error instanceof Error ? error.message : String(error)}`,
				{ cause: error },
			);
		}
		throw error;
	}
	const proxy = options.proxy ?? getProxyForUrl(options.provider, targetUrl, effectiveAccountKey) ?? "";
	if (host.Bun && !options.captureResponseHeaders) {
		// Native Bun and ws share this transport surface, despite different declarations.
		const NativeSocket = WebSocket as unknown as new (url: string, options: ModelWebSocketOptions) => ModelWebSocket;
		return new NativeSocket(url, { ...options, proxy });
	}
	const extraCa = resolveExtraCa();
	const tlsOptions: ConnectionOptions = {
		...options.tls,
		...(extraCa ? { ca: [...rootCertificates, extraCa] } : {}),
	};
	let agent: https.Agent | undefined;
	if (proxy) {
		try {
			agent = new HttpsProxyAgent(proxy, {
				...tlsOptions,
				...(effectiveAccountKey ? { maxCachedSessions: 0 } : {}),
			});
		} catch (error) {
			if (strict) {
				throw new ProxyStrictError(
					`Strict proxy mode failed to create WebSocket proxy agent: ${error instanceof Error ? error.message : String(error)}`,
					{ cause: error },
				);
			}
			throw error;
		}
	} else if (effectiveAccountKey && targetUrl.protocol === "wss:") {
		// Isolate direct/VPN WebSocket connections from Node's shared globalAgent TLS session cache.
		agent = new https.Agent({
			...tlsOptions,
			keepAlive: false,
			maxCachedSessions: 0,
		});
	}
	const socket = new Ws(url, {
		...tlsOptions,
		headers: options.headers,
		...(agent ? { agent } : {}),
	});
	// ws provides the DOM event facade and native ping control frames.
	const adapted = socket as unknown as ModelWebSocket;
	socket.on("upgrade", response => {
		const headers = new Headers();
		for (const [key, value] of Object.entries(response.headers)) {
			if (Array.isArray(value)) for (const entry of value) headers.append(key, entry);
			else if (value !== undefined) headers.set(key, value);
		}
		adapted.responseHeaders = headers;
	});
	return adapted;
}
