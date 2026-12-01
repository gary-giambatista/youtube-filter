import { matchesNegativity, NEGATIVITY_CONTEXT_LIMIT, NEGATIVITY_MATCH_STRENGTHS } from "../shared/negativity";
import type { PilotRow } from "../shared/pilot";

export function initializePilotScorePreview(section: Element, list: Element) {
	const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 2 });
	const preview = section.querySelector<HTMLElement>("#pilot-match-preview");
	const strength = section.querySelector<HTMLSelectElement>("#pilot-match-strength");
	const criteria = section.querySelector("#pilot-match-criteria");
	let rows: readonly PilotRow[] = [];

	function render() {
		const selection = strength?.value;
		const threshold = selection === "weak" || selection === "strong"
			? NEGATIVITY_MATCH_STRENGTHS[selection] : NEGATIVITY_MATCH_STRENGTHS.normal;
		if (preview) preview.hidden = !rows.some(({ score }) => score);
		if (criteria) {
			criteria.textContent = `Flags titles with at least ${percent.format(threshold)} negativity and ordinary context below ${percent.format(NEGATIVITY_CONTEXT_LIMIT)}.`;
		}

		list.replaceChildren(...rows.map(({ title, score }) => {
			const row = document.createElement("li");
			const details = document.createElement("small");
			if (score) {
				const decision = matchesNegativity(score.negativity, score.context, threshold) ? "Would flag" : "Would keep";
				details.textContent = `Negativity ${percent.format(score.negativity)} · Ordinary context ${percent.format(score.context)} · ${decision}`;
			} else {
				details.textContent = "Score unavailable";
			}
			row.append(title, details);
			return row;
		}));
	}

	strength?.addEventListener("change", render);
	return (next: readonly PilotRow[]) => {
		rows = next;
		render();
	};
}
