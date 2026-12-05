import { titleIdentity } from "../src/shared/holdout.ts";

export const TITLE_DATA_START = '<script type="application/json" id="titles">';
export const TITLE_DATA_END = "</script>";

export function readReviewPacketTitles(html: string): string[] {
	const openingTag = html.indexOf(TITLE_DATA_START);
	const start = openingTag + TITLE_DATA_START.length;
	const end = html.indexOf(TITLE_DATA_END, start);
	if (openingTag === -1 || end === -1) throw new Error("Expected a YouFilter review packet HTML file.");
	let data: unknown;
	try {
		data = JSON.parse(html.slice(start, end));
	} catch {
		throw new Error("The review packet's title data is invalid JSON.");
	}
	if (!Array.isArray(data) || !data.length
		|| !data.every((title) => typeof title === "string" && title.trim() && title.length <= 500)
		|| new Set(data.map(titleIdentity)).size !== data.length) {
		throw new Error("The review packet has invalid or repeated titles.");
	}
	return data;
}
