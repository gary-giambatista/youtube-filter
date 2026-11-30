import { isClassificationRequest, type Classification, type ClassificationResponse } from "../shared/classification";
import { isPilotToken, PILOT_SCORE, PILOT_SCORE_URL, PILOT_TOKEN_KEY, readPilotRows, readPilotTitles, type PilotResponse } from "../shared/pilot";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_PILOT__: boolean;

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
	if (!isClassificationRequest(message)) return;

	if (__YOUFILTER_MOCK__) {
		// Simulate cards arriving while a request is pending.
		setTimeout(() => sendResponse(classifyLocally(message.titles)), 120);
		return true;
	}

	sendResponse({ results: {} } satisfies ClassificationResponse);
});

if (__YOUFILTER_PILOT__) {
	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== PILOT_SCORE || !("titles" in message)) return;
		const titles = readPilotTitles(message.titles);
		if (!titles?.length) return;
		void scorePilotTitles(titles).then(sendResponse);
		return true;
	});
}

async function scorePilotTitles(titles: string[]): Promise<PilotResponse> {
	const items = titles.map((title, index) => ({ id: `t${index + 1}`, title }));
	try {
		const token: unknown = (await chrome.storage.session.get(PILOT_TOKEN_KEY))[PILOT_TOKEN_KEY];
		if (!isPilotToken(token)) return { error: "token" };
		const response = await fetch(PILOT_SCORE_URL, {
			method: "POST",
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ items }),
			cache: "no-store",
			credentials: "omit",
			redirect: "error",
			signal: AbortSignal.timeout(5_000),
		});
		if (response.status === 401) return { error: "token" };
		if (!response.ok) return { error: "unavailable" };
		const rows = readPilotRows(await response.json(), items);
		return rows ? { rows } : { error: "unavailable" };
	} catch {
		return { error: "unavailable" };
	}
}

function classifyLocally(titles: string[]): ClassificationResponse {
	const results = Object.fromEntries(titles.map((title): [string, Classification] => {
		if (title.includes("[mock:unavailable]")) return [title, { status: "unavailable" }];
		const negative = /\[mock:negative\]|\b(rage bait|outrage|humiliated)\b/i.test(title);
		return [title, { status: "ok", negative }];
	}));
	return { results };
}
