import { titleIdentity } from "./holdout";

export const SCORED_PREFIX = "pilotReviewScored:";

export async function titleDigest(title: string) {
	const input = new TextEncoder().encode(titleIdentity(title));
	const digest = await crypto.subtle.digest("SHA-256", input);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function rememberScoredTitles(titles: string[]) {
	const ids = await Promise.all(titles.map(titleDigest));
	if (ids.length) await chrome.storage.session.set(Object.fromEntries(ids.map((id) => [SCORED_PREFIX + id, true])));
}
