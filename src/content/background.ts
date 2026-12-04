import { isClassificationRequest, type Classification, type ClassificationResponse } from "../shared/classification";
import { isPilotToken, PILOT_SCORE, PILOT_SCORE_PATH, readPilotRows, readPilotTitles, type PilotResponse, type PilotRow } from "../shared/pilot";
import { EMPTY_PILOT_METRICS, PILOT_METRIC_KEYS, PILOT_METRICS_KEY, readCount, readPilotMetrics, type PilotMetrics } from "../shared/pilotMetrics";
import { DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "../shared/retryAfter";
import { initializePilotAutomaticAccess } from "./pilotAutomaticAccess";
import { openPilotScoreCache } from "./pilotScoreCache";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_PILOT__: boolean;
declare const __YOUFILTER_PILOT_ORIGIN__: string;

const PILOT_SCORE_URL = __YOUFILTER_PILOT_ORIGIN__ + PILOT_SCORE_PATH;
const COOLDOWN_KEY = "pilotScoreCooldown";
let pilotCooldown: Promise<number> | undefined;
let pilotMetricsWrite = Promise.resolve();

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
	initializePilotAutomaticAccess(scoreAndRecordPilotTitles);
	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== PILOT_SCORE
			|| !("titles" in message) || !("token" in message) || !isPilotToken(message.token)) return;
		const titles = readPilotTitles(message.titles);
		if (!titles?.length) return;
		void scoreAndRecordPilotTitles(titles, message.token).then(sendResponse);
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

async function scoreAndRecordPilotTitles(titles: string[], token: string, hasConsent?: () => Promise<boolean>): Promise<PilotResponse> {
	const metrics = { ...EMPTY_PILOT_METRICS, scoringClicks: Number(!hasConsent),
		automaticBatches: Number(!!hasConsent), titlesChecked: titles.length };
	const result: PilotResponse = await scorePilotTitles(titles, token, metrics, hasConsent)
		.catch(() => ({ error: "unavailable" }));
	const scored = "rows" in result ? result.rows.filter(({ score }) => score).length : 0;
	metrics.cacheHits = "rows" in result ? result.cachedCount : 0;
	metrics.unavailableScores = titles.length - scored;
	pilotMetricsWrite = pilotMetricsWrite.then(async () => {
		const stored = await chrome.storage.session.get(PILOT_METRICS_KEY);
		const totals = readPilotMetrics(stored[PILOT_METRICS_KEY]);
		for (const key of PILOT_METRIC_KEYS) totals[key] += metrics[key];
		await chrome.storage.session.set({ [PILOT_METRICS_KEY]: totals });
	}).catch(() => {});
	await pilotMetricsWrite;
	return result;
}

async function scorePilotTitles(titles: string[], token: string, metrics: PilotMetrics, hasConsent?: () => Promise<boolean>): Promise<PilotResponse> {
	const cache = await openPilotScoreCache(PILOT_SCORE_URL, token, titles);
	const cachedCount = cache.scores.size;
	const missing = titles.filter((title) => !cache.scores.has(title));
	let retryAt: number | undefined;
	if (missing.length) {
		const result = await requestPilotScores(missing, token, metrics, hasConsent);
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

type WorkerResult = { rows: PilotRow[]; inputTokens?: number } | { retryAt: number } | { error: "token" };

async function requestPilotScores(titles: string[], token: string, metrics: PilotMetrics, hasConsent?: () => Promise<boolean>): Promise<WorkerResult | undefined> {
	const pausedUntil = await readPilotCooldown();
	if (pausedUntil > Date.now()) {
		metrics.cooldownSkips = 1;
		return { retryAt: pausedUntil };
	}
	// Automatic scoring may have been disabled while waiting on the cache or cooldown.
	if (hasConsent && !await hasConsent()) return;

	const items = titles.map((title, index) => ({ id: `t${index + 1}`, title }));
	metrics.workerRequests = 1;
	metrics.titlesSent = items.length;
	const started = performance.now();
	const result = await fetchPilotScores(items, token);
	metrics.workerTimeMs = Math.round(performance.now() - started);
	if (!result || "error" in result) {
		metrics.workerFailures = 1;
	} else if ("retryAt" in result) {
		metrics.cooldownResponses = 1;
		result.retryAt = await pausePilotScoring(result.retryAt);
	} else if (result.inputTokens !== undefined) {
		metrics.inputTokens = result.inputTokens;
		metrics.tokenReports = 1;
	}
	return result;
}

async function fetchPilotScores(items: { id: string; title: string }[], token: string): Promise<WorkerResult | undefined> {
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
			if (delay) return { retryAt: now + delay * 1_000 };
		}
		if (!response.ok) return;
		const body: unknown = await response.json();
		const rows = readPilotRows(body, items);
		if (!rows) return;
		const inputTokens = body && typeof body === "object" && "inputTokens" in body
			? readCount(body.inputTokens) : undefined;
		return { rows, inputTokens };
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
