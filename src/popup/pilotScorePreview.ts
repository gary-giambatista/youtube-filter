import { matchesScoredNegativity, NEGATIVITY_CONTEXT_LIMIT, NEGATIVITY_MATCH_STRENGTHS, readNegativityStrength } from "../shared/negativity";
import { PILOT_AUTOMATIC_TITLE_LIMIT, PILOT_PREVIEW_APPLY, PILOT_PREVIEW_CAPTURE,
	PILOT_PREVIEW_CLEAR, PILOT_PREVIEW_STATE, PILOT_PREVIEW_UPDATE, readPilotHoverMode, readPilotPreviewOptions,
	readPilotPreviewRows, readPilotTitles, type PilotPreviewEffect, type PilotPreviewOptions, type PilotPreviewState, type PilotRow } from "../shared/pilot";

type Capture = { tabId: number; id: string; titles: string[] };

async function activeTabId() {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	return tab?.id;
}

export async function capturePilotPreview(): Promise<(Capture & { incognito: boolean }) | undefined> {
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
	const tabId = tab?.id;
	if (tabId === undefined) return;
	const response: unknown = await chrome.tabs.sendMessage(tabId, PILOT_PREVIEW_CAPTURE).catch(() => undefined);
	if (!response || typeof response !== "object" || !("id" in response) || typeof response.id !== "string"
		|| !("titles" in response)) return;
	const titles = readPilotTitles(response.titles);
	if (titles) return { tabId, id: response.id, titles, incognito: tab.incognito === true };
}

async function sendPageAction(message: unknown, expectedTab?: number) {
	try {
		const tabId = await activeTabId();
		if (tabId === undefined || (expectedTab !== undefined && tabId !== expectedTab)) return;
		const count: unknown = await chrome.tabs.sendMessage(tabId, message);
		if (typeof count === "number" && Number.isSafeInteger(count) && count >= 0) return count;
	} catch {
		return;
	}
}

export function initializePilotScorePreview(section: Element, list: Element) {
	const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
	const preview = section.querySelector<HTMLElement>("#pilot-match-preview");
	const strengthOptions = section.querySelector<HTMLElement>("#pilot-preview-strength");
	const presentationOptions = section.querySelector<HTMLElement>("#pilot-preview-presentation");
	const strength = section.querySelector<HTMLSelectElement>("#pilot-match-strength");
	const effect = section.querySelector<HTMLSelectElement>("#pilot-preview-effect");
	const hoverOptions = section.querySelector<HTMLElement>("#pilot-hover-options");
	const hoverMode = section.querySelector<HTMLSelectElement>("#pilot-hover-mode");
	const criteria = section.querySelector("#pilot-match-criteria");
	const apply = section.querySelector<HTMLButtonElement>("#pilot-preview-apply");
	const clear = section.querySelector<HTMLButtonElement>("#pilot-preview-clear");
	const status = section.querySelector("#pilot-preview-status");
	const scoreStatus = section.querySelector("#pilot-status");
	let rows: readonly PilotRow[] = [];
	let capture: Capture | undefined;
	let simulated = false;
	let automatic = false;
	let automaticOptions: PilotPreviewOptions | undefined;
	let flagCount = 0;
	let activeId: string | undefined;
	let pendingActions = 0;
	let pageActions = Promise.resolve();

	function selectedOptions(): PilotPreviewOptions {
		if (automatic && automaticOptions) return automaticOptions;
		return {
			effect: effect?.value === "hide" ? "hide" : "blur",
			hover: readPilotHoverMode(hoverMode?.value),
			strength: readNegativityStrength(strength?.value),
		};
	}

	function updateButtons() {
		if (apply) {
			apply.hidden = !!capture && activeId === capture.id;
			apply.disabled = pendingActions > 0 || flagCount === 0;
			apply.textContent = selectedOptions().effect === "hide" ? "Hide flagged titles" : "Blur flagged titles";
		}
		if (clear) {
			clear.hidden = activeId === undefined;
			clear.disabled = pendingActions > 0;
		}
	}

	function render() {
		const options = selectedOptions();
		const threshold = NEGATIVITY_MATCH_STRENGTHS[options.strength];
		if (preview) preview.hidden = !rows.some(({ score }) => score);
		if (strengthOptions) strengthOptions.hidden = automatic;
		if (presentationOptions) presentationOptions.hidden = automatic;
		if (hoverOptions) hoverOptions.hidden = options.effect !== "blur";
		if (criteria) {
			criteria.textContent = `Flags titles with at least ${percent.format(threshold)} negativity and ordinary context below ${percent.format(NEGATIVITY_CONTEXT_LIMIT)}.`;
		}

		flagCount = 0;
		list.replaceChildren(...rows.map(({ title, score }) => {
			const row = document.createElement("li");
			const details = document.createElement("small");
			if (score) {
				const match = matchesScoredNegativity(score, options.strength);
				if (match) flagCount++;
				const decision = match ? "Would flag" : "Would keep";
				const context = score.context === undefined ? "" : ` · Ordinary context ${percent.format(score.context)}`;
				details.textContent = `Negativity ${percent.format(score.negativity)}${context} · ${decision}`;
			} else {
				details.textContent = "Score unavailable";
			}
			row.append(title, details);
			return row;
		}));
		updateButtons();
	}

	function reportPreview(count: number, effect: PilotPreviewEffect) {
		if (!status) return;
		const verb = effect === "hide" ? "Hid" : "Blurred";
		status.textContent = count ? `${verb} ${count} flagged title${count === 1 ? "" : "s"} on this page.`
			: "No flagged cards left to preview on this page.";
	}

	function queuePageAction(action: () => Promise<void>) {
		pendingActions++;
		updateButtons();
		pageActions = pageActions.then(action).finally(() => {
			pendingActions--;
			updateButtons();
		});
	}

	function changeSettings() {
		render();
		if (automatic || !capture || activeId !== capture.id) return;
		const { id, tabId } = capture;
		const options = selectedOptions();
		queuePageAction(async () => {
			if (activeId !== id) return;
			const count = await sendPageAction({ type: PILOT_PREVIEW_UPDATE, id, options }, tabId);
			if (count === undefined) {
				activeId = undefined;
				if (status) status.textContent = "The scored page changed. Score it again to apply a preview.";
				return;
			}
			reportPreview(count, options.effect);
		});
	}

	strength?.addEventListener("change", changeSettings);
	effect?.addEventListener("change", changeSettings);
	hoverMode?.addEventListener("change", changeSettings);
	apply?.addEventListener("click", () => {
		if (!capture || pendingActions || !flagCount || activeId === capture.id) return;
		const { id, tabId } = capture;
		const options = selectedOptions();
		const message = { type: PILOT_PREVIEW_APPLY, id, rows, options, simulated };
		const previousId = activeId;
		activeId = id;
		queuePageAction(async () => {
			const count = await sendPageAction(message, tabId);
			if (count === undefined) {
				activeId = previousId;
				if (status) status.textContent = "The scored page changed. Score it again to apply a preview.";
				return;
			}
			reportPreview(count, options.effect);
		});
	});
	clear?.addEventListener("click", () => {
		if (pendingActions || !activeId) return;
		const previousId = activeId;
		activeId = undefined;
		queuePageAction(async () => {
			const count = await sendPageAction(PILOT_PREVIEW_CLEAR);
			if (count === undefined) activeId = previousId;
			if (status) status.textContent = count === undefined ? "Could not clear the page preview." : "Page preview cleared.";
		});
	});

	return {
		showScores(next: readonly PilotRow[], source?: Capture, isSimulated = false) {
			rows = next;
			capture = source;
			simulated = isSimulated;
			automatic = false;
			render();
		},
		setAutomaticOptions(next: PilotPreviewOptions) {
			const previous = selectedOptions();
			automaticOptions = next;
			if (automatic) {
				render();
				if (status && (previous.strength !== next.strength || previous.effect !== next.effect)) status.textContent = "";
			}
		},
		async restore() {
			try {
				const tabId = await activeTabId();
				if (tabId === undefined) return;
				const state: PilotPreviewState | null = await chrome.tabs.sendMessage(tabId, PILOT_PREVIEW_STATE);
				if (!state || typeof state.id !== "string") return;
				const savedRows = readPilotPreviewRows(state.rows, state.automatic === true ? PILOT_AUTOMATIC_TITLE_LIMIT : undefined);
				const options = readPilotPreviewOptions(state.options);
				if (!savedRows?.length || !options) return;
				rows = savedRows;
				capture = { tabId, id: state.id, titles: rows.map(({ title }) => title) };
				activeId = state.id;
				simulated = state.simulated;
				automatic = state.automatic === true;
				if (automatic) {
					automaticOptions ??= options;
				} else {
					if (strength) strength.value = options.strength;
					if (effect) effect.value = options.effect;
					if (hoverMode) hoverMode.value = options.hover;
				}
				if (scoreStatus) scoreStatus.textContent = simulated ? "Showing simulated scores for this page."
					: "Showing previously scored recommendations.";
				render();
				const current = selectedOptions();
				if (current.strength === options.strength && current.effect === options.effect) reportPreview(state.count, options.effect);
			} catch {
				// The active tab can close before it replies.
			}
		},
	};
}
