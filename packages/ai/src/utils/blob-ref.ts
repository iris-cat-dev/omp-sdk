/** Session attachments store local image data as a content-addressed reference. */
export const BLOB_PREFIX = "blob:sha256:";
export const BLOB_HASH_RE = /^[a-f0-9]{64}$/;
const WRAPPED_BLOB_RE = /^data:[^;,]+;base64,blob:sha256:[a-f0-9]{64}$/;

export const UNRESOLVED_BLOB_IMAGE_PLACEHOLDER = "[image omitted: unresolved blob reference]";

export function isBlobRef(data: string): boolean {
	return data.startsWith(BLOB_PREFIX);
}

/** Validate the canonical suffix before using it to look up a local file. */
export function parseBlobRef(data: string): string | null {
	if (!isBlobRef(data)) return null;
	const hash = data.slice(BLOB_PREFIX.length);
	return BLOB_HASH_RE.test(hash) ? hash : null;
}

/** A bare or data-URL-wrapped reference at the wire boundary has not been hydrated. */
export function isUnresolvedBlobRef(value: string | undefined): boolean {
	return value !== undefined && (parseBlobRef(value) !== null || WRAPPED_BLOB_RE.test(value));
}
