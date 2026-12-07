import { PILOT_AUTOMATIC_BATCH_LIMIT, PILOT_PAGE_COUNTS, type PilotPageCounts } from "../shared/pilot";
import { readCount } from "../shared/pilotMetrics";

const REFRESH_INTERVAL_MS = 750;

export function initializePilotPageCounts(section: Element) {
	const tools = section.querySelector<HTMLDetailsElement>("#pilot-tools");
	const counts = section.querySelector<HTMLElement>("#pilot-page-counts-values");
	const status = section.querySelector("#pilot-page-counts-status");
	if (!tools || !counts || !status) return;
	const fields = {
		loadedCards: counts.querySelector("#pilot-loaded-count"),
		filteredCards: counts.querySelector("#pilot-filtered-count"),
		automaticallyScoredTitles: counts.querySelector("#pilot-automatic-score-count"),
		automaticBatches: counts.querySelector("#pilot-automatic-batch-count"),
	} satisfies Record<keyof PilotPageCounts, Element | null>;
	let timer: number | undefined;
	let pending = false;

	async function readPageCounts(): Promise<unknown> {
		try {
			const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
			if (tab?.id !== undefined) return await chrome.tabs.sendMessage(tab.id, PILOT_PAGE_COUNTS, { frameId: 0 });
		} catch {
			return;
		}
	}

	async function refresh() {
		if (pending) return;
		pending = true;
		const response = await readPageCounts();
		pending = false;
		if (!tools?.open || !counts || !status) return;
		const data = response && typeof response === "object" ? response as Record<string, unknown> : {};
		let available = true;
		for (const [name, output] of Object.entries(fields)) {
			const value = readCount(data[name]);
			if (value === undefined) {
				available = false;
				break;
			}
			const text = name === "automaticBatches" ? `${value} of ${PILOT_AUTOMATIC_BATCH_LIMIT}` : value.toLocaleString();
			if (output && output.textContent !== text) output.textContent = text;
		}
		counts.hidden = !available;
		const message = available ? "" : "Open or refresh a YouTube Home or watch page to see counts.";
		if (status.textContent !== message) status.textContent = message;
	}

	tools.addEventListener("toggle", () => {
		window.clearInterval(timer);
		if (!tools.open) return;
		void refresh();
		timer = window.setInterval(() => { void refresh(); }, REFRESH_INTERVAL_MS);
	});
}
