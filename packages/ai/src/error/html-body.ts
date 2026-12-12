const HTML_DOCUMENT_PATTERN = /^\s*(?:<!doctype\s+html\b|<html\b)/i;
const HTML_TITLE_PATTERN = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i;
const HTML_NOISE_PATTERN = /<!--[\s\S]*?(?:-->|$)|<(script|style|noscript|svg)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi;
const HTML_TAG_PATTERN = /<[^>]*>/g;
const MAX_HTML_SUMMARY_CHARS = 200;

const HTML_ENTITIES: Record<string, string> = {
	"&amp;": "&",
	"&lt;": "<",
	"&gt;": ">",
	"&quot;": '"',
	"&#39;": "'",
	"&#x27;": "'",
	"&apos;": "'",
	"&nbsp;": " ",
};

function cleanHtmlFragment(fragment: string): string {
	return fragment
		.replace(HTML_TAG_PATTERN, " ")
		.replace(/&(?:amp|lt|gt|quot|#39|#x27|apos|nbsp);/gi, match => HTML_ENTITIES[match.toLowerCase()] ?? match)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_HTML_SUMMARY_CHARS);
}

/** Summarizes an HTML error page without displaying markup, scripts or styles. */
export function summarizeHtmlErrorBody(body: string, status: number, contentType?: string | null): string | undefined {
	if (!contentType?.toLowerCase().includes("text/html") && !HTML_DOCUMENT_PATTERN.test(body)) return undefined;
	const clean = body.replace(HTML_NOISE_PATTERN, " ");
	const title = HTML_TITLE_PATTERN.exec(clean)?.[1];
	return (title && cleanHtmlFragment(title)) || cleanHtmlFragment(clean) || `HTTP ${status} HTML error page`;
}
