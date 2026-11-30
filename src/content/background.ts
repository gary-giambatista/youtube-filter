import { isClassificationRequest, type Classification, type ClassificationResponse } from "../shared/classification";

declare const __YOUFILTER_MOCK__: boolean;

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
	if (!isClassificationRequest(message)) return;

	if (__YOUFILTER_MOCK__) {
		// Simulate cards arriving while a request is pending.
		setTimeout(() => sendResponse(classifyLocally(message.titles)), 120);
		return true;
	}

	sendResponse({ results: {} } satisfies ClassificationResponse);
});

function classifyLocally(titles: string[]): ClassificationResponse {
	const results = Object.fromEntries(titles.map((title): [string, Classification] => {
		if (title.includes("[mock:unavailable]")) return [title, { status: "unavailable" }];
		const negative = /\[mock:negative\]|\b(rage bait|outrage|humiliated)\b/i.test(title);
		return [title, { status: "ok", negative }];
	}));
	return { results };
}
