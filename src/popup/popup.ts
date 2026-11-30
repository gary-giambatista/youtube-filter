import { BLUR_LEVELS, PREVIEW_OPTIONS, readSettings, SETTINGS_KEY, writeSettings, type Settings } from "../shared/settings";

async function initialize() {
	const stored: Record<string, unknown> = await chrome.storage.local.get(SETTINGS_KEY).catch(() => ({}));
	const settings = readSettings(stored[SETTINGS_KEY]);
	bindToggle("#negativity-filter", "negativity", settings);
	bindToggle("#shorts-filter", "shorts", settings);
	bindOptions("#filter-blur-options", BLUR_LEVELS, "blur", settings);
	bindOptions("#video-hover-preview-options", PREVIEW_OPTIONS, "preview", settings);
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
	if (!toggle || !status) return;
	toggle.checked = settings[setting];
	status.textContent = toggle.checked ? "Enabled" : "Disabled";
	toggle.addEventListener("change", () => {
		settings[setting] = toggle.checked;
		status.textContent = toggle.checked ? "Enabled" : "Disabled";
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
