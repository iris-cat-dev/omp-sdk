/**
 * Tiny-model UI labels for spawned subagents.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import taskLabelSystemPrompt from "../prompts/system/task-label.md" with { type: "text" };
import { generateSessionTitle } from "../utils/title-generator";

const TASK_LABEL_SYSTEM_PROMPT = prompt.render(taskLabelSystemPrompt);
const LANGUAGE_NAMES = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

function labelLanguage(locale: string | undefined): string | undefined {
	if (!locale) return undefined;
	try {
		const [tag] = Intl.getCanonicalLocales(locale);
		if (!tag) return undefined;
		const language = tag === "zh-CN" ? "Simplified Chinese" : LANGUAGE_NAMES.of(tag);
		return language ? `${language} (${tag})` : undefined;
	} catch {
		return undefined;
	}
}

/** True when a generated label is just the spawn handle, including `Name-2`. */
export function labelEchoesHandle(handle: string | undefined, label: string): boolean {
	if (!handle) return false;
	if (label.localeCompare(handle, undefined, { sensitivity: "accent" }) === 0) return true;
	const separator = handle.lastIndexOf("-");
	if (separator <= 0) return false;
	const prefix = handle.slice(0, separator);
	const suffix = handle.slice(separator + 1);
	return /^\d+$/.test(suffix) && prefix.localeCompare(label, undefined, { sensitivity: "accent" }) === 0;
}

/** Compresses a delegated assignment into a one-sentence UI label via the tiny title model — fired by the executor spawn path because the task wire schema no longer carries a `description`; null on empty input or failure. */
export async function generateTaskLabel(
	assignment: string,
	registry: ModelRegistry,
	settings: Settings,
	sessionId?: string,
	signal?: AbortSignal,
	locale?: string,
): Promise<string | null> {
	const text = assignment.trim();
	if (!text) return null;
	const language = labelLanguage(locale);
	const systemPrompt = language
		? `${TASK_LABEL_SYSTEM_PROMPT}\n- Write the label in ${language}, even if the assignment is in another language. Preserve filenames, identifiers, and proper names as written.`
		: TASK_LABEL_SYSTEM_PROMPT;
	try {
		const label = await generateSessionTitle(
			text,
			registry,
			settings,
			sessionId,
			undefined,
			undefined,
			systemPrompt,
			signal,
		);
		if (!label || labelEchoesHandle(sessionId, label)) return null;
		return label;
	} catch (err) {
		logger.debug("task-label: generation failed", {
			titleSessionId: sessionId,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}
