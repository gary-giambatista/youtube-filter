import { HOLDOUT_SCHEMA, readHoldoutItem, titleIdentity, type HoldoutItem } from "../shared/holdout";
import { PILOT_COLLECT, readPilotTitles } from "../shared/pilot";

const DRAFT_KEY = "pilotReviewDraft";
const LABEL_PREFIX = "pilotReviewLabel:";
const SCORED_PREFIX = "pilotReviewScored:";

export async function collectPilotTitles() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	if (tab?.id === undefined) return;
	return readPilotTitles(await chrome.tabs.sendMessage(tab.id, PILOT_COLLECT).catch(() => undefined));
}

async function titleDigest(title: string) {
	const input = new TextEncoder().encode(titleIdentity(title));
	const digest = await crypto.subtle.digest("SHA-256", input);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function rememberScoredTitles(titles: string[]) {
	const ids = await Promise.all(titles.map(titleDigest));
	if (ids.length) await chrome.storage.session.set(Object.fromEntries(ids.map((id) => [SCORED_PREFIX + id, true])));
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
			const content = JSON.stringify({ schema: HOLDOUT_SCHEMA, items }, null, 2) + "\n";
			const link = document.createElement("a");
			link.href = URL.createObjectURL(new Blob([content], { type: "application/json" }));
			link.download = "youfilter-holdout.json";
			link.hidden = true;
			document.body.append(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(link.href), 1_000);
		} catch {
			status.textContent = "Could not download the review. Try again.";
		}
	});
	void refresh();
	return refresh;
}
