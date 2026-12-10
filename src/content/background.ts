import { isClassificationRequest, type Classification, type ClassificationResponse } from "../shared/classification";
import { JEV_CONTEXT_RUBRIC } from "../shared/jev";
import { JEV_NORMAL_WATCH_RUBRIC } from "../shared/normalWatch";
import { isPilotToken, PILOT_COOLDOWN_KEY, PILOT_DAILY_LIMIT_ERROR, PILOT_SCORE, PILOT_SCORE_PATH, PUBLIC_SCORE_PATH,
	readPilotCooldown, readPilotRows, readPilotTitles, type PilotCooldown, type PilotResponse, type PilotRow } from "../shared/pilot";
import { EMPTY_PILOT_METRICS, PILOT_METRIC_KEYS, PILOT_METRICS_KEY, readCount, readPilotMetrics, type PilotMetrics } from "../shared/pilotMetrics";
import { DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "../shared/retryAfter";
import { initializePilotAutomaticAccess } from "./pilotAutomaticAccess";
import { openPilotScoreCache, pilotScoreCacheScope } from "./pilotScoreCache";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_PILOT__: boolean;
declare const __YOUFILTER_AUTOMATIC__: boolean;
declare const __YOUFILTER_SCORING_ORIGIN__: string;
declare const __YOUFILTER_RELEASE_SCORER__: boolean;

const SCORE_URL = __YOUFILTER_SCORING_ORIGIN__ + (__YOUFILTER_RELEASE_SCORER__ ? PUBLIC_SCORE_PATH : PILOT_SCORE_PATH);
const SCORE_RUBRIC = __YOUFILTER_RELEASE_SCORER__ ? JEV_NORMAL_WATCH_RUBRIC : JEV_CONTEXT_RUBRIC;
let pilotCooldown: Promise<PilotCooldown | undefined> | undefined;
let pilotMetricsWrite = Promise.resolve();
type PilotScoreScope = {
	cacheKey: string;
	incognito: boolean;
	pending: Map<string, Promise<PilotResponse>>;
	callers: number;
	revision: number;
	cacheReset?: Promise<void>;
};
const activePilotScores = new Map<string, PilotScoreScope>();

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
	if (!isClassificationRequest(message)) return;

	if (__YOUFILTER_MOCK__) {
		// Simulate cards arriving while a request is pending.
		setTimeout(() => sendResponse(classifyLocally(message.titles)), 120);
		return true;
	}

	sendResponse({ results: {} } satisfies ClassificationResponse);
});

if (__YOUFILTER_AUTOMATIC__) {
	initializePilotAutomaticAccess(scoreAndRecordPilotTitles);
}
if (__YOUFILTER_PILOT__) {
	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== PILOT_SCORE
			|| !("titles" in message) || !("token" in message) || !isPilotToken(message.token)) return;
		const titles = readPilotTitles(message.titles);
		if (!titles?.length) return;
		const incognito = "incognito" in message && message.incognito === true;
		void scoreAndRecordPilotTitles(titles, message.token, incognito).then(sendResponse);
		return true;
	});
}

function currentPilotCooldown() {
	pilotCooldown ??= chrome.storage.session.get(PILOT_COOLDOWN_KEY)
		.then((stored) => readPilotCooldown(stored[PILOT_COOLDOWN_KEY]), () => undefined);
	return pilotCooldown;
}

function pausePilotScoring(next: PilotCooldown) {
	const updated = currentPilotCooldown().then(async (current) => {
		if (current && current.retryAt >= next.retryAt) return current;
		await chrome.storage.session.set({ [PILOT_COOLDOWN_KEY]: next }).catch(() => {});
		return next;
	});
	pilotCooldown = updated;
	return updated;
}

async function scoreAndRecordPilotTitles(titles: string[], token: string | undefined, incognito: boolean, hasConsent?: () => Promise<boolean>): Promise<PilotResponse> {
	const metrics = { ...EMPTY_PILOT_METRICS, scoringClicks: Number(!hasConsent),
		automaticBatches: Number(!!hasConsent), titlesChecked: titles.length };
	const result: PilotResponse = await scorePilotTitles(titles, token, incognito, metrics, hasConsent)
		.catch(() => ({ error: "unavailable" }));
	if (!__YOUFILTER_PILOT__) return result;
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

async function scorePilotTitles(titles: string[], token: string | undefined, incognito: boolean, metrics: PilotMetrics, hasConsent?: () => Promise<boolean>): Promise<PilotResponse> {
	const scope = await pilotScoreCacheScope(SCORE_URL, token, incognito, SCORE_RUBRIC);
	const active = activePilotScores.get(scope) ?? { cacheKey: scope, incognito, pending: new Map(), callers: 0, revision: 0 };
	activePilotScores.set(scope, active);
	active.callers++;
	const revision = active.revision;
	try {
		while (active.revision === revision) {
			const overlaps = new Set(titles.flatMap((title) => {
				const pending = active.pending.get(title);
				return pending ? [pending] : [];
			}));
			if (overlaps.size) {
				await Promise.allSettled(overlaps);
				continue;
			}

			// Hold the titles through the cache write so queued callers read the new scores.
			const scoring = scoreCachedPilotTitles(active, revision, titles, token, metrics, hasConsent).finally(() => {
				for (const title of titles) active.pending.delete(title);
			});
			for (const title of titles) active.pending.set(title, scoring);
			return await scoring;
		}
		return { error: "token" };
	} finally {
		if (--active.callers === 0) activePilotScores.delete(scope);
	}
}

async function scoreCachedPilotTitles(active: PilotScoreScope, revision: number, titles: string[], token: string | undefined, metrics: PilotMetrics, hasConsent?: () => Promise<boolean>): Promise<PilotResponse> {
	const isCurrent = () => active.revision === revision;
	if (active.cacheReset) await active.cacheReset;
	const cache = await openPilotScoreCache(active.cacheKey, titles, active.incognito);
	if (!isCurrent()) return { error: "token" };
	const cachedCount = cache.scores.size;
	const missing = titles.filter((title) => !cache.scores.has(title));
	let cooldown: PilotCooldown | undefined;
	if (missing.length) {
		const result = await requestPilotScores(missing, token, metrics, isCurrent, hasConsent);
		if (!isCurrent()) return { error: "token" };
		if (result && "error" in result) {
			active.revision++;
			active.cacheReset = cache.clear();
			await active.cacheReset;
			return result;
		}
		if (result && "retryAt" in result) {
			cooldown = result;
		} else if (result) {
			await cache.save(result.rows);
			if (!isCurrent()) return { error: "token" };
			for (const { title, score } of result.rows) {
				if (score) cache.scores.set(title, score);
			}
		} else if (!cachedCount) {
			return { error: "unavailable" };
		}
	}
	return {
		rows: titles.map((title) => ({ title, score: cache.scores.get(title) })),
		cachedCount,
		...cooldown,
		...(hasConsent && metrics.cooldownSkips > 0 && { skippedForCooldown: true }),
	};
}

type WorkerResult = { rows: PilotRow[]; inputTokens?: number } | PilotCooldown | { error: "token" };

async function requestPilotScores(titles: string[], token: string | undefined, metrics: PilotMetrics, isCurrent: () => boolean, hasConsent?: () => Promise<boolean>): Promise<WorkerResult | undefined> {
	const cooldown = await currentPilotCooldown();
	if (cooldown && cooldown.retryAt > Date.now()) {
		metrics.cooldownSkips = 1;
		return cooldown;
	}
	// Automatic scoring may have been disabled while waiting on the cache or cooldown.
	if (hasConsent && !await hasConsent()) return;
	if (!isCurrent()) return;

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
		return pausePilotScoring(result);
	} else if (result.inputTokens !== undefined) {
		metrics.inputTokens = result.inputTokens;
		metrics.tokenReports = 1;
	}
	return result;
}

async function fetchPilotScores(items: { id: string; title: string }[], token: string | undefined): Promise<WorkerResult | undefined> {
	try {
		const response = await fetch(SCORE_URL, {
			method: "POST",
			headers: { "Content-Type": "application/json", ...(token && { Authorization: `Bearer ${token}` }) },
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
			if (delay) {
				const body: unknown = response.status === 429 ? await response.json().catch(() => undefined) : undefined;
				const reason = body && typeof body === "object" && "error" in body && body.error === PILOT_DAILY_LIMIT_ERROR
					? PILOT_DAILY_LIMIT_ERROR : undefined;
				return { retryAt: now + delay * 1_000, reason };
			}
		}
		if (!response.ok) return;
		const body: unknown = await response.json();
		const rows = readPilotRows(body, items, SCORE_RUBRIC);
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
