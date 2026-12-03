import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "../shared/jev";
import { PILOT_BATCH_SIZE } from "../shared/pilot";
import { PILOT_METRICS_KEY, readPilotMetrics, type PilotMetrics } from "../shared/pilotMetrics";
import { downloadJson } from "./downloadJson";

async function readSessionMetrics() {
	const stored = await chrome.storage.session.get(PILOT_METRICS_KEY);
	return readPilotMetrics(stored[PILOT_METRICS_KEY]);
}

function renderPilotMetrics(list: Element, totals: PilotMetrics) {
	const averageMs = totals.workerRequests
		? `${Math.round(totals.workerTimeMs / totals.workerRequests)} ms`
		: "—";
	const usage = totals.tokenReports
		? `${totals.inputTokens.toLocaleString()} (${totals.tokenReports} of ${totals.workerRequests} requests)`
		: "—";
	const rows = [
		["Scoring clicks", totals.scoringClicks],
		["Automatic batches", totals.automaticBatches],
		["Titles checked", totals.titlesChecked],
		["Cache hits", totals.cacheHits],
		["Worker requests attempted", totals.workerRequests],
		["Titles in requests", totals.titlesSent],
		["Unavailable scores", totals.unavailableScores],
		["Other Worker request failures", totals.workerFailures],
		["Cooldown responses", totals.cooldownResponses],
		["Batches paused by cooldown", totals.cooldownSkips],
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
}

export function initializePilotMetrics(section: HTMLElement, mode: "local" | "hosted") {
	const list = section.querySelector("#pilot-metrics-values");
	const download = section.querySelector<HTMLButtonElement>("#pilot-metrics-download");
	const status = section.querySelector("#pilot-metrics-status");
	if (!list || !download || !status) return;

	download.addEventListener("click", async () => {
		status.textContent = "";
		try {
			const totals = await readSessionMetrics();
			if (!totals.scoringClicks && !totals.automaticBatches) {
				download.disabled = true;
				return;
			}
			downloadJson("youfilter-pilot-metrics.json", {
				schema: "youfilter-pilot-metrics-v1",
				mode,
				model: JEV_MODEL,
				rubric: JEV_CONTEXT_RUBRIC,
				maxBatchSize: PILOT_BATCH_SIZE,
				totals,
			});
		} catch {
			status.textContent = "Could not download the metrics. Try again.";
		}
	});

	const refresh = async () => {
		try {
			const totals = await readSessionMetrics();
			renderPilotMetrics(list, totals);
			download.disabled = !totals.scoringClicks && !totals.automaticBatches;
			status.textContent = "";
		} catch {
			list.replaceChildren();
			download.disabled = true;
			status.textContent = "Could not load session metrics.";
		}
	};
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === "session" && PILOT_METRICS_KEY in changes) void refresh();
	});
	return refresh;
}
