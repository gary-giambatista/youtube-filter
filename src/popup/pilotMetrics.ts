import { PILOT_METRICS_KEY, readPilotMetrics } from "../shared/pilotMetrics";

export async function refreshPilotMetrics(list: Element) {
	try {
		const stored = await chrome.storage.session.get(PILOT_METRICS_KEY);
		const totals = readPilotMetrics(stored[PILOT_METRICS_KEY]);
		const averageMs = totals.workerRequests
			? `${Math.round(totals.workerTimeMs / totals.workerRequests)} ms`
			: "—";
		const usage = totals.tokenReports
			? `${totals.inputTokens.toLocaleString()} (${totals.tokenReports} of ${totals.workerRequests} requests)`
			: "—";
		const rows = [
			["Scoring clicks", totals.scoringClicks],
			["Titles checked", totals.titlesChecked],
			["Cache hits", totals.cacheHits],
			["Worker requests attempted", totals.workerRequests],
			["Titles in requests", totals.titlesSent],
			["Unavailable scores", totals.unavailableScores],
			["Other Worker request failures", totals.workerFailures],
			["Cooldown responses", totals.cooldownResponses],
			["Clicks paused by cooldown", totals.cooldownSkips],
			["Average Worker request time", averageMs],
			["Reported Jev input tokens", usage],
		] as const;
		list.replaceChildren(...rows.flatMap(([name, value]) => {
			const term = document.createElement("dt");
			term.textContent = name;
			const description = document.createElement("dd");
			description.textContent = typeof value === "number" ? value.toLocaleString() : value;
			return [term, description];
		}));
	} catch {
		const term = document.createElement("dt");
		term.textContent = "Session metrics";
		const description = document.createElement("dd");
		description.textContent = "Unavailable";
		list.replaceChildren(term, description);
	}
}
