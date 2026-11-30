export const SETTINGS_KEY = "userSettings";

export const BLUR_LEVELS = ["weak", "medium", "strong", "hide"] as const;
export const PREVIEW_OPTIONS = ["show", "hide"] as const;

export type Settings = {
	negativity: boolean;
	shorts: boolean;
	blur: typeof BLUR_LEVELS[number];
	preview: typeof PREVIEW_OPTIONS[number];
};

export function readSettings(value: unknown): Settings {
	const settings: Settings = { negativity: true, shorts: true, blur: "medium", preview: "show" };
	if (!Array.isArray(value)) return settings;

	for (const entry of value as unknown[]) {
		if (!entry || typeof entry !== "object" || !("name" in entry)) continue;
		switch (entry.name) {
			case "negativityFilterToggleState":
				if ("enabled" in entry && typeof entry.enabled === "boolean") settings.negativity = entry.enabled;
				break;
			case "shortsFilterToggleState":
				if ("enabled" in entry && typeof entry.enabled === "boolean") settings.shorts = entry.enabled;
				break;
			case "filterBlurOptions": {
				const stored = "activeSetting" in entry ? entry.activeSetting : undefined;
				settings.blur = BLUR_LEVELS.find((option) => option === stored) ?? settings.blur;
				break;
			}
			case "videoHoverPreviewOptions": {
				const stored = "activeSetting" in entry ? entry.activeSetting : undefined;
				settings.preview = PREVIEW_OPTIONS.find((option) => option === stored) ?? settings.preview;
				break;
			}
		}
	}
	return settings;
}

export function writeSettings(settings: Settings) {
	return [
		{ name: "negativityFilterToggleState", type: "filter", selector: "#negativity-filter", enabled: settings.negativity },
		{ name: "shortsFilterToggleState", type: "filter", selector: "#shorts-filter", enabled: settings.shorts },
		{ name: "filterBlurOptions", type: "setting", selector: "#filter-blur-options", activeSetting: settings.blur },
		{ name: "videoHoverPreviewOptions", type: "setting", selector: "#video-hover-preview-options", activeSetting: settings.preview },
	];
}
