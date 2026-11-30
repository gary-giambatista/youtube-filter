import { isClassificationRequest, type Classification, type ClassificationResponse } from "../shared/classification";
import { isPilotToken, PILOT_SCORE, PILOT_SCORE_URL, readPilotRows, readPilotTitles, type PilotResponse, type PilotRow } from "../shared/pilot";
import { DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "../shared/retryAfter";
import { openPilotScoreCache } from "./pilotScoreCache";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_PILOT__: boolean;

const COOLDOWN_KEY = "pilotScoreCooldown";
let pilotCooldown: Promise<number> | undefined;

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
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== PILOT_SCORE
			|| !("titles" in message) || !("token" in message) || !isPilotToken(message.token)) return;
		const titles = readPilotTitles(message.titles);
		if (!titles?.length) return;
		void scorePilotTitles(titles, message.token).then(sendResponse, () => sendResponse({ error: "unavailable" } satisfies PilotResponse));
		return true;
	});
}

function readPilotCooldown() {
	pilotCooldown ??= chrome.storage.session.get(COOLDOWN_KEY).then((stored) => {
		const until = stored[COOLDOWN_KEY];
		return typeof until === "number" && Number.isSafeInteger(until) ? until : 0;
	}).catch(() => 0);
	return pilotCooldown;
}

function pausePilotScoring(retryAt: number) {
	pilotCooldown = readPilotCooldown().then(async (current) => {
		if (current >= retryAt) return current;
		await chrome.storage.session.set({ [COOLDOWN_KEY]: retryAt }).catch(() => {});
		return retryAt;
	});
	return pilotCooldown;
}

async function scorePilotTitles(titles: string[], token: string): Promise<PilotResponse> {
	const cache = await openPilotScoreCache(token, titles);
	const cachedCount = cache.scores.size;
	const missing = titles.filter((title) => !cache.scores.has(title));
	let retryAt: number | undefined;
	if (missing.length) {
		const result = await requestPilotScores(missing, token);
		if (result && "error" in result) {
			await cache.clear();
			return result;
		}
		if (result && "retryAt" in result) {
			retryAt = result.retryAt;
		} else if (result) {
			await cache.save(result.rows);
			for (const { title, score } of result.rows) {
				if (score) cache.scores.set(title, score);
			}
		} else if (!cachedCount) {
			return { error: "unavailable" };
		}
	}
	return { rows: titles.map((title) => ({ title, score: cache.scores.get(title) })), cachedCount, retryAt };
}

type WorkerResult = { rows: PilotRow[] } | { retryAt: number } | { error: "token" };

async function requestPilotScores(titles: string[], token: string): Promise<WorkerResult | undefined> {
	const pausedUntil = await readPilotCooldown();
	if (pausedUntil > Date.now()) return { retryAt: pausedUntil };

	const items = titles.map((title, index) => ({ id: `t${index + 1}`, title }));
	try {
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
		if (response.status === 429 || response.status === 503) {
			const now = Date.now();
			const delay = retryAfterSeconds(response.headers.get("retry-after"), now)
				?? (response.status === 429 ? DEFAULT_RETRY_AFTER_SECONDS : undefined);
			if (delay) return { retryAt: await pausePilotScoring(now + delay * 1_000) };
		}
		if (!response.ok) return;
		const rows = readPilotRows(await response.json(), items);
		if (rows) return { rows };
	} catch {
		return;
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
