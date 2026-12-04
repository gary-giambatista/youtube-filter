import { readNegativityStrength } from "./negativity.ts";
import { PILOT_AUTO_STRENGTH_KEY, readPilotHoverMode, type PilotPreviewOptions } from "./pilot.ts";

export const PILOT_AUTOMATIC_OPTION_KEYS = {
	strength: PILOT_AUTO_STRENGTH_KEY,
	effect: "youfilterPilotAutoEffect",
	hover: "youfilterPilotAutoHover",
} as const;

const keys = Object.values(PILOT_AUTOMATIC_OPTION_KEYS);

export function observePilotAutomaticOptions(onChange: (options: PilotPreviewOptions) => void) {
	let revision = 0;
	let initialized = false;
	const refresh = async () => {
		const current = ++revision;
		const stored = await chrome.storage.local.get(keys).catch(() => undefined);
		if (current !== revision || (!stored && initialized)) return;
		const { strength, effect, hover } = PILOT_AUTOMATIC_OPTION_KEYS;
		initialized = true;
		onChange({
			strength: readNegativityStrength(stored?.[strength]),
			effect: stored?.[effect] === "hide" ? "hide" : "blur",
			hover: readPilotHoverMode(stored?.[hover]),
		});
	};
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === "local" && keys.some((key) => key in changes)) void refresh();
	});
	void refresh();
}
