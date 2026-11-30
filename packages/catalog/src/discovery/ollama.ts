import { isRecord } from "../utils";

/** Normalize `/api/show` capabilities; older Ollama servers omit them. */
export function parseOllamaCapabilities(
	value: unknown,
): { reasoning?: boolean; input: ("text" | "image")[]; supportsTools?: boolean } | undefined {
	if (Array.isArray(value)) {
		let reasoning = false;
		let vision = false;
		let supportsTools = false;
		for (const entry of value) {
			if (typeof entry !== "string") continue;
			switch (entry.toLowerCase()) {
				case "thinking":
					reasoning = true;
					break;
				case "vision":
				case "image":
					vision = true;
					break;
				case "tools":
					supportsTools = true;
					break;
			}
		}
		return { reasoning, input: vision ? ["text", "image"] : ["text"], supportsTools };
	}
	if (!isRecord(value)) return undefined;
	return {
		reasoning: typeof value.thinking === "boolean" ? value.thinking : undefined,
		input: value.vision === true || value.image === true ? ["text", "image"] : ["text"],
		supportsTools: typeof value.tools === "boolean" ? value.tools : undefined,
	};
}
