import type { Model } from "@oh-my-pi/pi-ai/types";
import { untilAborted } from "@oh-my-pi/pi-utils";

/** Resolve configured headers for one request using the same precedence as turn dispatch. */
export async function withResolvedHeaders(model: Model, signal: AbortSignal | undefined): Promise<Model> {
	const resolveHeaders = model.resolveHeaders;
	if (!resolveHeaders) return model;
	const headers = await untilAborted(signal, () => resolveHeaders(signal));
	signal?.throwIfAborted();
	return { ...model, resolveHeaders: undefined, headers: headers ? { ...headers } : undefined };
}
