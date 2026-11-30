import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "./jev.ts";

export const LOCAL_PILOT_ORIGIN = "http://127.0.0.1:8787";
export const PILOT_SCORE_PATH = "/v1/score";
export const PILOT_BATCH_SIZE = 16;
export const PILOT_TOKEN_KEY = "youfilterPilotToken";
export const PILOT_COLLECT = "youfilterPilotCollect";
export const PILOT_SCORE = "youfilterPilotScore";

export type PilotRow = {
	title: string;
	score?: { negativity: number; context: number };
};

export type PilotResponse = { rows: PilotRow[]; cachedCount: number; retryAt?: number } | { error: "token" | "unavailable" };

export function hostedPilotOrigin(value: string | undefined) {
	if (!value || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i.test(value)) {
		throw new Error("Set YOUFILTER_PILOT_ORIGIN to the HTTPS origin of the pilot Worker, without a path or port.");
	}
	return new URL(value).origin;
}

export function isPilotToken(value: unknown): value is string {
	return typeof value === "string" && /^[!-~]{1,256}$/.test(value);
}

export function readPilotTitles(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || value.length > PILOT_BATCH_SIZE) return;
	if (!value.every((title) => typeof title === "string" && title.length <= 500 && title.trim())) return;
	return [...new Set(value.map((title: string) => title.trim()))];
}

function isProbability(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value <= 1;
}

export function readPilotRows(payload: unknown, items: { id: string; title: string }[]): PilotRow[] | undefined {
	if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== JEV_MODEL
		|| !("rubric" in payload) || payload.rubric !== JEV_CONTEXT_RUBRIC
		|| !("results" in payload) || !Array.isArray(payload.results) || payload.results.length > items.length) return;

	const requested = new Set(items.map(({ id }) => id));
	const seen = new Set<string>();
	const byId = new Map<string, PilotRow["score"]>();
	for (const result of payload.results as unknown[]) {
		if (!result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string"
			|| !requested.has(result.id) || seen.has(result.id)) return;
		seen.add(result.id);
		if ("status" in result && result.status === "ok"
			&& "negativeProbability" in result && isProbability(result.negativeProbability)
			&& "contextProbability" in result && isProbability(result.contextProbability)) {
			byId.set(result.id, { negativity: result.negativeProbability, context: result.contextProbability });
		}
	}
	return items.map(({ id, title }) => ({ title, score: byId.get(id) }));
}
