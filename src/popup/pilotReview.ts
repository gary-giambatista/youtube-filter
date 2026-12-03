import { HOLDOUT_SCHEMA, readHoldoutItem, type HoldoutItem } from "../shared/holdout";
import { PILOT_COLLECT, readPilotTitles } from "../shared/pilot";
import { SCORED_PREFIX, titleDigest } from "../shared/pilotReviewStorage";
import { downloadJson } from "./downloadJson";

const DRAFT_KEY = "pilotReviewDraft";
const LABEL_PREFIX = "pilotReviewLabel:";

export async function collectPilotTitles() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	if (tab?.id === undefined) return;
	return readPilotTitles(await chrome.tabs.sendMessage(tab.id, PILOT_COLLECT).catch(() => undefined));
}

function exportableLabels(data: Record<string, unknown>) {
	const items: HoldoutItem[] = [];
	for (const [key, value] of Object.entries(data)) {
		if (!key.startsWith(LABEL_PREFIX) || data[SCORED_PREFIX + key.slice(LABEL_PREFIX.length)] === true) continue;
		const label = readHoldoutItem(value);
		if (label) items.push(label);
	}
	return items;
}

export function initializePilotReview(section: HTMLElement) {
	const capture = section.querySelector<HTMLButtonElement>("#pilot-review-capture");
	const download = section.querySelector<HTMLButtonElement>("#pilot-review-download");
	const list = section.querySelector("#pilot-review-titles");
	const status = section.querySelector("#pilot-review-status");
	const counts = section.querySelector("#pilot-review-counts");
	if (!capture || !download || !list || !status || !counts) return;
	const labels: Record<string, string> = { "": "Unlabeled", keep: "Keep", flag: "Flag" };
	let renderRequest = 0;

	const updateCounts = (data: Record<string, unknown>) => {
		const items = exportableLabels(data);
		const flagged = items.filter(({ label }) => label === "flag").length;
		counts.textContent = `${items.length - flagged} keep · ${flagged} flag`;
		download.disabled = items.length === 0;
	};

	const refresh = async () => {
		const request = ++renderRequest;
		try {
			const data: Record<string, unknown> = await chrome.storage.session.get();
			const draft = readPilotTitles(data[DRAFT_KEY]) ?? [];
			const ids = await Promise.all(draft.map(titleDigest));
			if (request !== renderRequest) return false;
			list.replaceChildren();
			for (const [index, title] of draft.entries()) {
				const id = ids[index];
				if (data[SCORED_PREFIX + id] === true) continue;
				const labelKey = LABEL_PREFIX + id;
				const row = document.createElement("li");
				const label = document.createElement("label");
				const select = document.createElement("select");
				for (const [value, caption] of Object.entries(labels)) {
					const option = document.createElement("option");
					option.value = value;
					option.textContent = caption;
					select.append(option);
				}
				select.value = readHoldoutItem(data[labelKey])?.label ?? "";
				select.addEventListener("change", async () => {
					select.disabled = true;
					try {
						const label = readHoldoutItem({ title, label: select.value });
						if (label) await chrome.storage.session.set({ [labelKey]: label });
						else await chrome.storage.session.remove(labelKey);
						updateCounts(await chrome.storage.session.get());
					} catch {
						await refresh();
						status.textContent = "Could not save this label. Try again.";
					} finally {
						select.disabled = false;
					}
				});
				label.append(title, select);
				row.append(label);
				list.append(row);
			}
			updateCounts(data);
			return true;
		} catch {
			status.textContent = "Could not load your review.";
			return false;
		}
	};

	capture.addEventListener("click", async () => {
		capture.disabled = true;
		try {
			const titles = await collectPilotTitles();
			if (!titles) {
				status.textContent = "Open or refresh a YouTube home or watch page.";
				return;
			}
			const data: Record<string, unknown> = await chrome.storage.session.get();
			const ids = await Promise.all(titles.map(titleDigest));
			const seen = new Set<string>();
			const draft = titles.filter((_, index) => {
				const id = ids[index];
				if (seen.has(id) || data[SCORED_PREFIX + id] === true) return false;
				seen.add(id);
				return true;
			});
			if (!draft.length) {
				status.textContent = "No unseen titles found. Try scrolling or opening another page.";
				return;
			}
			await chrome.storage.session.set({ [DRAFT_KEY]: draft });
			if (await refresh()) status.textContent = `Collected ${draft.length} title${draft.length === 1 ? "" : "s"}.`;
		} catch {
			status.textContent = "Could not collect recommendations. Try again.";
		} finally {
			capture.disabled = false;
		}
	});

	download.addEventListener("click", async () => {
		try {
			const items = exportableLabels(await chrome.storage.session.get());
			if (!items.length) return;
			downloadJson("youfilter-holdout.json", { schema: HOLDOUT_SCHEMA, items });
		} catch {
			status.textContent = "Could not download the review. Try again.";
		}
	});
	void refresh();
	return refresh;
}
