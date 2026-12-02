const LANGUAGE_NAMES = new Intl.DisplayNames("en", { type: "language", fallback: "none" });

/** Provider-only instruction; the host locale is not part of the user's message. */
export function resolveSubagentTitleInstruction(locale: string | undefined): string | undefined {
	if (!locale) return undefined;
	try {
		const [tag] = Intl.getCanonicalLocales(locale);
		if (!tag) return undefined;
		const language = tag === "zh-CN" ? "Simplified Chinese" : LANGUAGE_NAMES.of(tag);
		return language
			? `For each native \`task\` spawn, use ${language} (${tag}) for its \`title\` field, even if the assignment is in another language. Preserve filenames and identifiers. Do not change the assignment, other fields, or your reply language.`
			: undefined;
	} catch {
		return undefined;
	}
}
