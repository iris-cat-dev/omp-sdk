import {
	captureComposerPredictionSource,
	type ComposerPredictionSource,
	isComposerPredictionCurrent,
	runComposerPrediction,
} from "../../session/composer-prediction";
import { cfgComposerPredictions } from "../settings";
import type { InteractiveModeContext } from "../types";

type PredictionContext = Pick<InteractiveModeContext, "settings" | "viewSession" | "focusedAgentId" | "editor" | "ui">;

/**
 * Composer predictions: once a turn completes, run an ephemeral side turn on
 * the session's model and context (the same prompt prefix, so it reads the
 * prompt cache) asking for the user's likely next message, then offer it as
 * ghost text in the empty composer. Tab or Right inserts it; nothing is sent.
 */
export class ComposerPredictionController {
	readonly #ctx: PredictionContext;
	readonly #deadlineMs: number | undefined;
	#abort: AbortController | undefined;
	#prediction: { text: string; source: ComposerPredictionSource } | undefined;

	constructor(ctx: PredictionContext, options: { deadlineMs?: number } = {}) {
		this.#ctx = ctx;
		this.#deadlineMs = options.deadlineMs;
	}

	/** The prediction for the conversation as it stands now, if one is ready. */
	get text(): string | undefined {
		const prediction = this.#prediction;
		if (!prediction || !this.#isCurrent(prediction.source)) return undefined;
		return prediction.text;
	}

	/** Predict the next message for the turn that just completed, superseding any earlier prediction. */
	request(): void {
		this.cancel();
		if (!cfgComposerPredictions.get(this.#ctx.settings)) return;
		// A focused subagent's "user" is the parent agent, not the person at the composer.
		if (this.#ctx.focusedAgentId !== undefined) return;
		// Any draft, even whitespace, means this is not a fresh composer.
		if (this.#ctx.editor.getText()) return;
		const source = captureComposerPredictionSource(this.#ctx.viewSession);
		if (!source) return;
		const abort = new AbortController();
		this.#abort = abort;
		void this.#run(source, abort);
	}

	/** Abort an in-flight prediction and clear the shown one. */
	cancel(): void {
		this.#abort?.abort();
		this.#abort = undefined;
		if (!this.#prediction) return;
		this.#prediction = undefined;
		this.#ctx.ui.requestRender();
	}

	async #run(source: ComposerPredictionSource, abort: AbortController): Promise<void> {
		try {
			const text = await runComposerPrediction(source, abort.signal, this.#deadlineMs);
			if (!text || this.#abort !== abort || !this.#isCurrent(source)) return;
			this.#prediction = { text, source };
			this.#ctx.ui.requestRender();
		} finally {
			if (this.#abort === abort) this.#abort = undefined;
		}
	}

	#isCurrent(source: ComposerPredictionSource): boolean {
		return this.#ctx.viewSession === source.session && isComposerPredictionCurrent(source);
	}
}
