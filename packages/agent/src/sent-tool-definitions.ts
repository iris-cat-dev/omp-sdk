import type { Context, Message, Tool } from "@oh-my-pi/pi-ai";

/**
 * Last wire definition this Agent sent for each tool name, so a provider that keeps
 * withdrawn tools declared (Anthropic `tool_removal`) can re-declare them byte-identically.
 * Used by prepareProviderCall and Agent.buildSideRequestContext.
 */
export class SentToolDefinitions {
	#byName = new Map<string, Tool>();

	/** Remember the definitions a request is about to send. */
	record(tools: readonly Tool[]): void {
		for (const tool of tools) this.#byName.set(tool.name, tool);
	}

	snapshot(): Tool[] {
		return [...this.#byName.values()];
	}

	/**
	 * Attach inactive definitions in the latest declaration's order. Prefer the last definition
	 * actually sent, falling back to standby definitions after a process restart. Before the
	 * transcript has a declaration, attach all standby definitions that are not already active.
	 */
	withInactiveTools(context: Context, standby?: readonly Tool[]): Context {
		const inactiveTools = context.tools?.length
			? this.#inactiveFor(context.messages, context.tools, standby)
			: undefined;
		if (!inactiveTools && !context.inactiveTools) return context;
		return { ...context, inactiveTools };
	}

	#inactiveFor(messages: readonly Message[], active: readonly Tool[], standby?: readonly Tool[]): Tool[] | undefined {
		let declared: readonly string[] | undefined;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (message?.role === "assistant" && message.requestControls?.tools) {
				declared = message.requestControls.tools.declared;
				break;
			}
		}
		if (!declared && !standby?.length) return undefined;
		const activeNames = new Set(active.map(tool => tool.name));
		const inactive: Tool[] = [];
		if (declared) {
			for (const name of declared) {
				if (activeNames.has(name)) continue;
				const tool = this.#byName.get(name) ?? standby?.find(candidate => candidate.name === name);
				if (tool) inactive.push(tool);
			}
		} else if (standby) {
			for (const tool of standby) {
				if (!activeNames.has(tool.name)) inactive.push(tool);
			}
		}
		return inactive.length > 0 ? inactive : undefined;
	}
}
