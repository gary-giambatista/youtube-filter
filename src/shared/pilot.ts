import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "./jev.ts";
import { readNegativityStrength, type NegativityScore, type NegativityStrength } from "./negativity.ts";
import { JEV_NORMAL_WATCH_RUBRIC } from "./normalWatch.ts";

export const LOCAL_PILOT_ORIGIN = "http://127.0.0.1:8787";
export const PILOT_SCORE_PATH = "/v1/score";
export const PUBLIC_SCORE_PATH = "/v1/public-score";
export const PILOT_BATCH_SIZE = 16;
export const PILOT_AUTOMATIC_BATCH_LIMIT = 4;
export const PILOT_AUTOMATIC_TITLE_LIMIT = PILOT_BATCH_SIZE * PILOT_AUTOMATIC_BATCH_LIMIT;
export const PILOT_TOKEN_KEY = "youfilterPilotToken";
export const PILOT_COOLDOWN_KEY = "pilotScoreCooldown";
export const PILOT_DAILY_LIMIT_ERROR = "daily_title_limit";
export const SCORING_PAUSED_ERROR = "scoring_paused";
export const PILOT_COLLECT = "youfilterPilotCollect";
export const PILOT_SCORE = "youfilterPilotScore";
export const PILOT_AUTO_STATE = "youfilterPilotAutoState";
export const PILOT_AUTO_SET = "youfilterPilotAutoSet";
export const PILOT_AUTO_CHANGED = "youfilterPilotAutoChanged";
export const PILOT_AUTO_SCORE = "youfilterPilotAutoScore";
export const PILOT_AUTO_CONFIRM = "youfilterPilotAutoConfirm";
export const PILOT_AUTO_FAILURE = "youfilterPilotAutoFailure";
export const PILOT_AUTO_STRENGTH_KEY = "youfilterPilotAutoStrength";
export const PILOT_PREVIEW_CAPTURE = "youfilterPilotPreviewCapture";
export const PILOT_PREVIEW_APPLY = "youfilterPilotPreviewApply";
export const PILOT_PREVIEW_UPDATE = "youfilterPilotPreviewUpdate";
export const PILOT_PREVIEW_CLEAR = "youfilterPilotPreviewClear";
export const PILOT_PREVIEW_STATE = "youfilterPilotPreviewState";
export const PILOT_PAGE_COUNTS = "youfilterPilotPageCounts";

export type PilotPageCounts = {
	loadedCards: number;
	filteredCards: number;
	automaticallyScoredTitles: number;
	automaticBatches: number;
};

export type PilotPreviewEffect = "blur" | "hide";
export const PILOT_HOVER_MODE_KEY = "youfilterPilotHoverMode";
export type PilotHoverMode = "blur" | "show";

export function readPilotHoverMode(value: unknown): PilotHoverMode {
	return value === "show" ? "show" : "blur";
}

export type PilotRow = {
	title: string;
	score?: NegativityScore;
};

export type ScoringRubric = typeof JEV_CONTEXT_RUBRIC | typeof JEV_NORMAL_WATCH_RUBRIC;

export type PilotPreviewOptions = {
	effect: PilotPreviewEffect;
	hover: PilotHoverMode;
	strength: NegativityStrength;
};

export type PilotPreviewState = {
	id: string;
	rows: readonly PilotRow[];
	simulated: boolean;
	automatic?: boolean;
	options: PilotPreviewOptions;
	count: number;
};

export function readPilotPreviewOptions(value: unknown): PilotPreviewOptions | undefined {
	if (!value || typeof value !== "object" || !("effect" in value)
		|| (value.effect !== "blur" && value.effect !== "hide")) return;
	return {
		effect: value.effect,
		hover: readPilotHoverMode("hover" in value ? value.hover : undefined),
		strength: readNegativityStrength("strength" in value ? value.strength : undefined),
	};
}

export function readScoringCooldownReason(value: unknown) {
	if (value === PILOT_DAILY_LIMIT_ERROR || value === SCORING_PAUSED_ERROR) return value;
}

export type PilotCooldown = { retryAt: number; reason?: ReturnType<typeof readScoringCooldownReason> };

export function readPilotCooldown(value: unknown): PilotCooldown | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return { retryAt: value };
	if (!value || typeof value !== "object" || !("retryAt" in value)
		|| typeof value.retryAt !== "number" || !Number.isSafeInteger(value.retryAt) || value.retryAt <= 0) return;
	const reason = "reason" in value ? readScoringCooldownReason(value.reason) : undefined;
	return { retryAt: value.retryAt, reason };
}

type PilotFailureReason = "token" | "unavailable";
export type PilotAutomaticFailure = { reason: PilotFailureReason; canRetry: boolean };
export type PilotResponse = ({
	rows: PilotRow[];
	cachedCount: number;
	skippedForCooldown?: true;
} & Partial<PilotCooldown>) | { error: PilotFailureReason };

export function readPilotAutomaticFailure(value: unknown): PilotAutomaticFailure | undefined {
	if (value && typeof value === "object" && "reason" in value && (value.reason === "token" || value.reason === "unavailable")
		&& "canRetry" in value && typeof value.canRetry === "boolean") return { reason: value.reason, canRetry: value.canRetry };
}

export function hostedScoringOrigin(value: string | undefined, setting: "YOUFILTER_PILOT_ORIGIN" | "YOUFILTER_PUBLIC_ORIGIN") {
	if (!value || !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/?$/i.test(value)) {
		throw new Error(`Set ${setting} to the HTTPS origin of the scoring Worker, without a path or port.`);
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

export function readPilotPreviewRows(value: unknown, limit = PILOT_BATCH_SIZE, combinedScore = false): PilotRow[] | undefined {
	if (!Array.isArray(value) || value.length > limit) return;
	const rows: PilotRow[] = [];
	for (const row of value as unknown[]) {
		if (!row || typeof row !== "object" || !("title" in row) || typeof row.title !== "string"
			|| !row.title || row.title.length > 500) return;
		const score = "score" in row ? row.score : undefined;
		if (score === undefined) {
			rows.push({ title: row.title });
		} else {
			if (!score || typeof score !== "object" || !("negativity" in score) || !isProbability(score.negativity)) return;
			if (combinedScore) {
				if ("context" in score) return;
				rows.push({ title: row.title, score: { negativity: score.negativity } });
			} else {
				if (!("context" in score) || !isProbability(score.context)) return;
				rows.push({ title: row.title, score: { negativity: score.negativity, context: score.context } });
			}
		}
	}
	return rows;
}

export function readPilotRows(payload: unknown, items: { id: string; title: string }[], rubric: ScoringRubric = JEV_CONTEXT_RUBRIC): PilotRow[] | undefined {
	if (!payload || typeof payload !== "object" || !("model" in payload) || payload.model !== JEV_MODEL
		|| !("rubric" in payload) || payload.rubric !== rubric
		|| !("results" in payload) || !Array.isArray(payload.results) || payload.results.length > items.length) return;

	const requested = new Set(items.map(({ id }) => id));
	const seen = new Set<string>();
	const byId = new Map<string, PilotRow["score"]>();
	for (const result of payload.results as unknown[]) {
		if (!result || typeof result !== "object" || !("id" in result) || typeof result.id !== "string"
			|| !requested.has(result.id) || seen.has(result.id)) return;
		seen.add(result.id);
		if (!("status" in result) || result.status !== "ok" || !("negativeProbability" in result) || !isProbability(result.negativeProbability)) continue;
		if (rubric === JEV_NORMAL_WATCH_RUBRIC) byId.set(result.id, { negativity: result.negativeProbability });
		else if ("contextProbability" in result && isProbability(result.contextProbability)) {
			byId.set(result.id, { negativity: result.negativeProbability, context: result.contextProbability });
		}
	}
	return items.map(({ id, title }) => ({ title, score: byId.get(id) }));
}
