export const PILOT_METRICS_KEY = "pilotMetricsV1";

export const EMPTY_PILOT_METRICS = {
	scoringClicks: 0,
	automaticBatches: 0,
	titlesChecked: 0,
	cacheHits: 0,
	unavailableScores: 0,
	workerRequests: 0,
	titlesSent: 0,
	workerFailures: 0,
	cooldownResponses: 0,
	cooldownSkips: 0,
	workerTimeMs: 0,
	inputTokens: 0,
	tokenReports: 0,
};

export type PilotMetrics = typeof EMPTY_PILOT_METRICS;
export const PILOT_METRIC_KEYS = Object.keys(EMPTY_PILOT_METRICS) as (keyof PilotMetrics)[];

export function readCount(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
}

export function readPilotMetrics(data: unknown): PilotMetrics {
	const totals = { ...EMPTY_PILOT_METRICS };
	if (data && typeof data === "object") {
		for (const key of PILOT_METRIC_KEYS) {
			totals[key] = readCount((data as Record<string, unknown>)[key]) ?? 0;
		}
	}
	return totals;
}
