import { BLUR_LEVELS, PREVIEW_OPTIONS, readSettings, SETTINGS_KEY, writeSettings, type Settings } from "../shared/settings";
import { isPilotToken, LOCAL_PILOT_ORIGIN, PILOT_AUTO_FAILURE, PILOT_AUTO_SET, PILOT_AUTO_STATE, PILOT_COOLDOWN_KEY, PILOT_DAILY_LIMIT_ERROR,
	PILOT_HOVER_MODE_KEY, PILOT_SCORE, PILOT_TOKEN_KEY, readPilotAutomaticFailure, readPilotCooldown, readPilotHoverMode,
	type PilotAutomaticFailure, type PilotPreviewOptions, type PilotResponse } from "../shared/pilot";
import { observePilotAutomaticOptions, PILOT_AUTOMATIC_OPTION_KEYS } from "../shared/pilotAutomaticOptions";
import { NEGATIVITY_MATCH_STRENGTHS } from "../shared/negativity";
import { rememberScoredTitles } from "../shared/pilotReviewStorage";
import { initializePilotMetrics } from "./pilotMetrics";
import { initializePilotPageCounts } from "./pilotPageCounts";
import { initializePilotReview } from "./pilotReview";
import { capturePilotPreview, initializePilotScorePreview } from "./pilotScorePreview";

declare const __YOUFILTER_PILOT__: boolean;
declare const __YOUFILTER_AUTOMATIC__: boolean;
declare const __YOUFILTER_SCORING_ORIGIN__: string;
declare const __YOUFILTER_PUBLIC_SCORING__: boolean;
declare const __YOUFILTER_MOCK__: boolean;

async function initialize() {
	const stored: Record<string, unknown> = await chrome.storage.local.get(SETTINGS_KEY).catch(() => ({}));
	const settings = readSettings(stored[SETTINGS_KEY]);
	bindToggle("#shorts-filter", "shorts", settings);
	if (__YOUFILTER_AUTOMATIC__) {
		void initializeScoring();
	}
	if (__YOUFILTER_MOCK__) {
		bindToggle("#negativity-filter", "negativity", settings);
		bindOptions("#filter-blur-options", BLUR_LEVELS, "blur", settings);
		bindOptions("#video-hover-preview-options", PREVIEW_OPTIONS, "preview", settings);
	}
}

async function initializeScoring() {
	const section = document.querySelector<HTMLElement>("main");
	const panel = section?.querySelector<HTMLElement>("#pilot");
	const cooldownStatus = panel?.querySelector<HTMLElement>("#pilot-cooldown-status");
	const automaticDestination = panel?.querySelector("#pilot-auto-destination");
	if (!section || !panel || !cooldownStatus || !automaticDestination) return;
	const local = __YOUFILTER_SCORING_ORIGIN__ === LOCAL_PILOT_ORIGIN;
	automaticDestination.textContent = __YOUFILTER_PUBLIC_SCORING__ ? "the YouFilter scoring server on Cloudflare and TypeSafe"
		: !__YOUFILTER_PILOT__ ? "the local scoring fixture on this device"
		: local ? "the local YouFilter scoring server and TypeSafe" : "the YouFilter scoring server on Cloudflare and TypeSafe";
	panel.hidden = false;
	const showCooldown = watchScoringCooldown(cooldownStatus);
	if (!__YOUFILTER_PILOT__) {
		initializeAutomaticOptions(section);
		void initializeAutomaticToggle(section);
		return;
	}

	const form = section.querySelector("#pilot-score-form");
	const tokenField = section.querySelector<HTMLInputElement>("#pilot-token");
	const button = form?.querySelector("button");
	const simulate = section.querySelector<HTMLButtonElement>("#pilot-simulate");
	const status = section.querySelector("#pilot-status");
	const list = section.querySelector("#pilot-results");
	const destination = section.querySelector("#pilot-destination");
	if (!form || !tokenField || !button || !simulate || !status || !list || !destination) return;
	destination.textContent = local ? "the local Worker" : new URL(__YOUFILTER_SCORING_ORIGIN__).hostname;
	const workerName = local ? "local Worker" : "hosted Worker";
	initializePilotPageCounts(section);
	const refreshMetrics = initializePilotMetrics(section, local ? "local" : "hosted");
	const refreshReview = initializePilotReview(section);
	const { showScores, restore, setAutomaticOptions } = initializePilotScorePreview(section, list);
	initializeAutomaticOptions(section, setAutomaticOptions);
	const hover = section.querySelector<HTMLSelectElement>("#pilot-hover-mode");
	if (hover) {
		const preferences: Record<string, unknown> = await chrome.storage.local.get(PILOT_HOVER_MODE_KEY).catch(() => ({}));
		hover.value = readPilotHoverMode(preferences[PILOT_HOVER_MODE_KEY]);
		hover.addEventListener("change", () => {
			void chrome.storage.local.set({ [PILOT_HOVER_MODE_KEY]: readPilotHoverMode(hover.value) }).catch(() => {});
		});
	}
	const saved: Record<string, unknown> = await chrome.storage.session.get(PILOT_TOKEN_KEY).catch(() => ({}));
	if (isPilotToken(saved[PILOT_TOKEN_KEY])) tokenField.value = saved[PILOT_TOKEN_KEY];
	void initializeAutomaticToggle(section, tokenField);
	await refreshMetrics?.();
	await restore();
	button.disabled = simulate.disabled = false;
	const runScoring = async (mode: "live" | "simulated") => {
		if (button.disabled) return;
		showScores([]);
		const token = mode === "live" ? tokenField.value.trim() : undefined;
		if (token !== undefined && !isPilotToken(token)) {
			status.textContent = "Enter a valid pilot token.";
			focusPilotToken(tokenField);
			return;
		}
		button.disabled = simulate.disabled = true;
		status.textContent = "Finding recommendations…";
		try {
			const capture = await capturePilotPreview();
			if (!capture) {
				status.textContent = "Open or refresh a YouTube home or watch page.";
				return;
			}
			const { titles } = capture;
			if (!titles.length) {
				status.textContent = "No recommendations found on this page yet.";
				return;
			}
			if (token === undefined) {
				const { weak, normal, strong } = NEGATIVITY_MATCH_STRENGTHS;
				const examples = [weak, normal, strong];
				showScores(titles.map((title, index) => ({
					title,
					score: { negativity: examples[index] ?? 0.1, context: index < examples.length ? 0.1 : 0.8 },
				})), capture, true);
				status.textContent = `Simulated scores for ${titles.length} recommendation${titles.length === 1 ? "" : "s"}.`;
				return;
			}
			await chrome.storage.session.set({ [PILOT_TOKEN_KEY]: token });
			status.textContent = `Scoring ${titles.length} recommendation${titles.length === 1 ? "" : "s"}…`;
			const response: PilotResponse | undefined = await chrome.runtime.sendMessage({ type: PILOT_SCORE, titles, token, incognito: capture.incognito });
			if (!response || "error" in response) {
				status.textContent = response?.error === "token" ? `The ${workerName} rejected this pilot token.`
					: `Scoring unavailable. Check the ${workerName} and try again.`;
				return;
			}
			await rememberScoredTitles(response.rows.filter((row) => row.score).map(({ title }) => title));
			await refreshReview?.();
			const scored = response.rows.filter((row) => row.score).length;
			const cacheNote = response.cachedCount ? ` (${response.cachedCount} cached)` : "";
			const summary = `Scored ${scored} of ${response.rows.length} recommendations${cacheNote}.`;
			if (response.reason === PILOT_DAILY_LIMIT_ERROR) {
				showCooldown(response);
				status.textContent = scored ? summary : "";
			} else if (response.retryAt) {
				const seconds = Math.ceil((response.retryAt - Date.now()) / 1_000);
				const retry = seconds > 0 ? `Try again in ${seconds} second${seconds === 1 ? "" : "s"}.` : "Try scoring again.";
				status.textContent = scored ? `${summary} ${retry}` : `Scoring paused. ${retry}`;
			} else {
				status.textContent = summary;
			}
			showScores(response.rows, capture);
		} catch {
			status.textContent = mode === "live" ? "Scoring unavailable. Try again." : "Simulation unavailable. Try again.";
		} finally {
			if (mode === "live") await refreshMetrics?.();
			button.disabled = simulate.disabled = false;
		}
	};
	form.addEventListener("submit", (event) => {
		event.preventDefault();
		void runScoring("live");
	});
	simulate.addEventListener("click", () => { void runScoring("simulated"); });
}

function focusPilotToken(tokenField: HTMLInputElement) {
	const automatic = tokenField.closest<HTMLDetailsElement>("#pilot-auto");
	const access = tokenField.closest("details");
	if (automatic) automatic.open = true;
	if (access) access.open = true;
	tokenField.focus();
}

function watchScoringCooldown(status: HTMLElement) {
	let timeout: number | undefined;
	const show = (value: unknown) => {
		window.clearTimeout(timeout);
		const pause = readPilotCooldown(value);
		if (!pause?.reason || pause.retryAt <= Date.now() || !Number.isFinite(new Date(pause.retryAt).getTime())) {
			status.hidden = true;
			status.textContent = "";
			return;
		}
		status.hidden = false;
		if (pause.reason === PILOT_DAILY_LIMIT_ERROR) {
			const reset = new Intl.DateTimeFormat(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(pause.retryAt);
			status.textContent = `Daily scoring limit reached. Try again after ${reset} (local time).`;
		} else {
			status.textContent = "Title scoring is temporarily paused. Recommendations without scores stay visible.";
		}
		timeout = window.setTimeout(() => show(pause), Math.min(pause.retryAt - Date.now(), 2_147_483_647));
	};
	let changed = false;
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area !== "session" || !(PILOT_COOLDOWN_KEY in changes)) return;
		changed = true;
		show(changes[PILOT_COOLDOWN_KEY].newValue);
	});
	void chrome.storage.session.get(PILOT_COOLDOWN_KEY).then((stored) => {
		if (!changed) show(stored[PILOT_COOLDOWN_KEY]);
	}, () => {});
	return show;
}

function initializeAutomaticOptions(section: HTMLElement, onChange?: (options: PilotPreviewOptions) => void) {
	const strength = section.querySelector<HTMLSelectElement>("#pilot-auto-strength");
	const effect = section.querySelector<HTMLSelectElement>("#pilot-auto-effect");
	const hover = section.querySelector<HTMLSelectElement>("#pilot-auto-hover");
	const hoverOptions = section.querySelector<HTMLElement>("#pilot-auto-hover-options");
	if (!strength || !effect || !hover || !hoverOptions) return;
	const controls = { strength, effect, hover };
	const status = document.querySelector("#save-status");
	const fields = ["strength", "effect", "hover"] as const;
	let saved: PilotPreviewOptions | undefined;
	for (const field of fields) {
		const select = controls[field];
		select.addEventListener("change", async () => {
			if (!saved) return;
			select.disabled = true;
			try {
				await chrome.storage.local.set({ [PILOT_AUTOMATIC_OPTION_KEYS[field]]: select.value });
				if (status) status.textContent = "";
			} catch {
				select.value = saved[field];
				if (status) status.textContent = "Could not save automatic filtering settings. Try again.";
			} finally {
				select.disabled = false;
			}
		});
	}
	observePilotAutomaticOptions((options) => {
		for (const field of fields) {
			controls[field].value = options[field];
			if (!saved) controls[field].disabled = false;
		}
		saved = options;
		hoverOptions.hidden = options.effect === "hide";
		onChange?.(options);
	});
}

async function initializeAutomaticToggle(section: HTMLElement, tokenField?: HTMLInputElement) {
	const details = section.querySelector<HTMLDetailsElement>("#pilot-auto");
	const button = details?.querySelector<HTMLButtonElement>("#pilot-auto-toggle");
	const retry = details?.querySelector<HTMLButtonElement>("#pilot-auto-retry");
	const status = details?.querySelector("#pilot-auto-status");
	const sharing = details?.querySelector<HTMLDetailsElement>("#pilot-sharing");
	const indicator = details?.querySelector<HTMLElement>("#pilot-auto-indicator");
	if (!details || !button || !retry || !status || !sharing || !indicator) return;
	const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
	const tabId = tab?.id;
	if (tabId === undefined) return;
	let enabled = await chrome.runtime.sendMessage({ type: PILOT_AUTO_STATE, tabId }).catch(() => false) === true;
	let failure: PilotAutomaticFailure | undefined;
	const renderState = () => {
		if (details.hasAttribute("data-enabled") !== enabled) {
			sharing.open = !enabled;
			if (enabled) button.removeAttribute("aria-describedby");
			else button.setAttribute("aria-describedby", "pilot-auto-disclosure pilot-auto-scope");
		}
		details.toggleAttribute("data-enabled", enabled);
		const state = enabled ? "On in this tab" : "Off";
		if (indicator.textContent !== state) indicator.textContent = state;
		indicator.hidden = false;
		button.textContent = enabled ? "Disable in this tab" : "Allow title sharing and enable";
		button.classList.toggle("primary", !enabled);
		retry.hidden = !enabled || !failure?.canRetry;
		if (enabled && failure) {
			const tokenRejected = __YOUFILTER_PILOT__ && failure.reason === "token";
			const reason = tokenRejected ? "The scoring server rejected the pilot token."
				: "Automatic scoring paused because the scoring service is unavailable.";
			const next = !failure.canRetry ? " This page has reached its scoring limit."
				: tokenRejected ? " Enter the current token, then retry." : "";
			status.textContent = reason + next;
			return;
		}
		status.textContent = "";
	};
	let receivedFailure = false;
	chrome.runtime.onMessage.addListener((message: unknown, sender) => {
		if (sender.id !== chrome.runtime.id || sender.tab?.id !== tabId || sender.frameId !== 0) return;
		if (!message || typeof message !== "object" || !("type" in message) || message.type !== PILOT_AUTO_FAILURE || !("failure" in message)) return;
		receivedFailure = true;
		failure = readPilotAutomaticFailure(message.failure);
		renderState();
	});
	if (enabled) details.open = true;
	renderState();
	button.disabled = false;
	if (enabled) {
		void chrome.tabs.sendMessage(tabId, PILOT_AUTO_FAILURE, { frameId: 0 }).then((value: unknown) => {
			if (receivedFailure || !enabled) return;
			failure = readPilotAutomaticFailure(value);
			renderState();
		}).catch(() => {});
	}
	const update = async (nextEnabled: boolean) => {
		const token = tokenField?.value.trim();
		if (__YOUFILTER_PILOT__ && tokenField && nextEnabled && !isPilotToken(token)) {
			status.textContent = "Enter a valid pilot token first.";
			focusPilotToken(tokenField);
			return;
		}
		button.disabled = retry.disabled = true;
		try {
			const result: unknown = await chrome.runtime.sendMessage({ type: PILOT_AUTO_SET, tabId, enabled: nextEnabled,
				...(__YOUFILTER_PILOT__ && { token }) });
			if (typeof result !== "boolean") {
				status.textContent = "Open or refresh a YouTube Home or watch page.";
				return;
			}
			enabled = result;
			if (!enabled) failure = undefined;
			renderState();
		} catch {
			status.textContent = "Could not update automatic filtering. Try again.";
		} finally {
			button.disabled = retry.disabled = false;
		}
	};
	button.addEventListener("click", () => { void update(!enabled); });
	retry.addEventListener("click", () => { if (enabled && failure?.canRetry) void update(true); });
}

async function saveSettings(settings: Settings) {
	const status = document.querySelector("#save-status");
	try {
		await chrome.storage.local.set({ [SETTINGS_KEY]: writeSettings(settings) });
		if (status) status.textContent = "";
	} catch {
		if (status) status.textContent = "Could not save your settings. Reopen the popup and try again.";
	}
}

function bindToggle(selector: string, setting: "negativity" | "shorts", settings: Settings) {
	const toggle = document.querySelector<HTMLInputElement>(`${selector} input[type="checkbox"]`);
	const status = document.querySelector(`${selector} .toggle-status`);
	if (!toggle) return;
	toggle.checked = settings[setting];
	if (status) status.textContent = toggle.checked ? "Enabled" : "Disabled";
	toggle.addEventListener("change", () => {
		settings[setting] = toggle.checked;
		if (status) status.textContent = toggle.checked ? "Enabled" : "Disabled";
		void saveSettings(settings);
	});
}

function bindOptions<K extends "blur" | "preview">(selector: string, options: readonly Settings[K][], setting: K, settings: Settings) {
	for (const radio of document.querySelectorAll<HTMLInputElement>(`${selector} input[type="radio"]`)) {
		const value = options.find((option) => option === radio.value);
		if (!value) continue;
		radio.checked = value === settings[setting];
		radio.addEventListener("change", () => {
			if (!radio.checked) return;
			settings[setting] = value;
			void saveSettings(settings);
		});
	}
}

void initialize();
