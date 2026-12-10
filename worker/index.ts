import { buildJevRequest, JEV_CONTEXT_RUBRIC, JEV_CONTEXT_SUFFIX, JEV_MODEL, readJevProbability } from "../src/shared/jev.ts";
import { JEV_NORMAL_WATCH_RUBRIC, normalWatchScoring } from "../src/shared/normalWatch.ts";
import { isPilotToken, PILOT_BATCH_SIZE, PILOT_DAILY_LIMIT_ERROR, PILOT_SCORE_PATH, PUBLIC_SCORE_PATH, SCORING_PAUSED_ERROR } from "../src/shared/pilot.ts";
import { readCount } from "../src/shared/pilotMetrics.ts";
import { DEFAULT_RETRY_AFTER_SECONDS, retryAfterSeconds } from "../src/shared/retryAfter.ts";

export { PilotTitleBudget } from "./pilotTitleBudget.ts";

const MAX_BODY_BYTES = 16_384;
const PROVIDER_URL = "https://api.typesafe.ai/v1/systemone";
const LIMIT_SECONDS = "60";
const PAUSE_SECONDS = "60";
const jsonHeaders = { "Cache-Control": "no-store" };

type Item = { id: string; title: string };
type RateLimiter = { limit(options: { key: string }): Promise<{ success: boolean }> };
type TitleBudget = { getByName(name: string): { fetch(request: Request): Promise<Response> } };
type Env = {
	TYPESAFE_API_KEY?: string;
	YOUFILTER_PILOT_TOKEN?: string;
	HOSTED_PILOT?: string;
	PILOT_SCORING_PAUSED?: string;
	PILOT_RATE_LIMITER?: RateLimiter;
	PILOT_TITLE_BUDGET?: TitleBudget;
	SCORING_MODE?: string;
	PUBLIC_SCORING_ENABLED?: string;
	PUBLIC_RATE_LIMITER?: RateLimiter;
	PUBLIC_TITLE_BUDGET?: TitleBudget;
};

function respond(data: object, status = 200, extraHeaders?: Record<string, string>) {
	return Response.json(data, { status, headers: { ...jsonHeaders, ...extraHeaders } });
}

async function authorized(header: string | null, expected: string) {
	const supplied = header?.match(/^Bearer (\S{1,256})$/i)?.[1];
	if (!supplied) return false;
	const encoder = new TextEncoder();
	const [a, b] = await Promise.all([supplied, expected].map(async (value) =>
		new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value))),
	));
	let differences = 0;
	for (let index = 0; index < a.length; index++) differences |= a[index] ^ b[index];
	return differences === 0;
}

async function readBody(request: Request): Promise<{ text: string } | { tooLarge: true }> {
	const reader = request.body?.getReader();
	if (!reader) return { text: "" };
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) return { text: text + decoder.decode() };
			bytes += value.byteLength;
			if (bytes > MAX_BODY_BYTES) {
				void reader.cancel().catch(() => {});
				return { tooLarge: true };
			}
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

function readItems(payload: unknown): Item[] | undefined {
	if (!payload || typeof payload !== "object" || !("items" in payload) || !Array.isArray(payload.items)) return;
	if (payload.items.length < 1 || payload.items.length > PILOT_BATCH_SIZE) return;
	const items: Item[] = [];
	const ids = new Set<string>();
	for (const item of payload.items as unknown[]) {
		if (!item || typeof item !== "object" || !("id" in item) || !("title" in item)) return;
		const { id, title } = item;
		if (typeof id !== "string" || !/^[a-zA-Z0-9-]{1,32}$/.test(id) || ids.has(id)) return;
		if (typeof title !== "string" || title.length > 500 || !title.trim()) return;
		ids.add(id);
		items.push({ id, title: title.trim() });
	}
	return items;
}

function readProviderResult(value: unknown) {
	if (!value || typeof value !== "object" || !("model" in value) || value.model !== JEV_MODEL) return;
	if (!("answers" in value) || !value.answers || typeof value.answers !== "object" || Array.isArray(value.answers)) return;
	const usage = "usage" in value ? value.usage : undefined;
	const inputTokens = usage && typeof usage === "object" && "input_tokens" in usage
		? readCount(usage.input_tokens) : undefined;
	return { answers: value.answers as Record<string, unknown>, inputTokens };
}

export function createWorker(providerFetch: typeof fetch = (input, init) => fetch(input, init)) {
	return {
		async fetch(request: Request, env: Env) {
			const publicScoring = env.SCORING_MODE === "public";
			const { pathname } = new URL(request.url);
			if (pathname !== (publicScoring ? PUBLIC_SCORE_PATH : PILOT_SCORE_PATH)) return respond({ error: "not_found" }, 404);
			if (request.method !== "POST") return respond({ error: "method_not_allowed" }, 405, { Allow: "POST" });
			const limiter = publicScoring ? env.PUBLIC_RATE_LIMITER : env.PILOT_RATE_LIMITER;
			const budget = publicScoring ? env.PUBLIC_TITLE_BUDGET : env.PILOT_TITLE_BUDGET;
			const limitKey = publicScoring ? request.headers.get("cf-connecting-ip") : "youfilter-scoring-pilot";
			if (publicScoring) {
				if (env.PUBLIC_SCORING_ENABLED !== "1") return respond({ error: SCORING_PAUSED_ERROR }, 503, { "Retry-After": PAUSE_SECONDS });
				if (!limiter || !budget || !limitKey) return respond({ error: "unavailable" }, 503);
			} else {
				const token = env.YOUFILTER_PILOT_TOKEN;
				if (!isPilotToken(token)) return respond({ error: "unavailable" }, 503);
				if (env.HOSTED_PILOT === "1" && (!limiter || !budget || token.length < 32)) return respond({ error: "unavailable" }, 503);
				if (!await authorized(request.headers.get("authorization"), token)) return respond({ error: "unauthorized" }, 401);
				if (env.PILOT_SCORING_PAUSED === "1") return respond({ error: SCORING_PAUSED_ERROR }, 503, { "Retry-After": PAUSE_SECONDS });
			}
			if (!env.TYPESAFE_API_KEY) return respond({ error: "unavailable" }, 503);
			if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
				return respond({ error: "expected_json" }, 415);
			}

			let items: Item[] | undefined;
			try {
				const body = await readBody(request);
				if ("tooLarge" in body) return respond({ error: "body_too_large" }, 413);
				items = readItems(JSON.parse(body.text));
			} catch {
				return respond({ error: "invalid_request" }, 400);
			}
			if (!items) return respond({ error: "invalid_request" }, 400);

			if (limiter && limitKey) {
				try {
					const { success } = await limiter.limit({ key: limitKey });
					if (!success) return respond({ error: "rate_limited" }, 429, { "Retry-After": LIMIT_SECONDS });
				} catch {
					return respond({ error: "unavailable" }, 503);
				}
			}

			const uniqueTitles = new Map<string, Item>();
			for (const item of items) {
				if (!uniqueTitles.has(item.title)) uniqueTitles.set(item.title, item);
			}
			if (budget) {
				try {
					const reserved = await budget.getByName("global").fetch(new Request("https://budget.internal/reserve", {
						method: "POST", body: String(uniqueTitles.size),
					}));
					const retryAfter = reserved.status === 429 && reserved.headers.get("retry-after");
					if (retryAfter) return respond({ error: PILOT_DAILY_LIMIT_ERROR }, 429, { "Retry-After": retryAfter });
					if (reserved.status !== 204) return respond({ error: "unavailable" }, 503);
				} catch {
					return respond({ error: "unavailable" }, 503);
				}
			}
			try {
				const titles = [...uniqueTitles.values()];
				const providerRequest = publicScoring ? normalWatchScoring.buildRequest(titles) : buildJevRequest(titles, JEV_CONTEXT_RUBRIC);
				const upstream = await providerFetch(PROVIDER_URL, {
					method: "POST",
					headers: { Authorization: `Bearer ${env.TYPESAFE_API_KEY}`, "Content-Type": "application/json" },
					body: JSON.stringify(providerRequest),
					redirect: "manual",
					signal: AbortSignal.timeout(3_000),
				});
				if (!upstream.ok) {
					const busy = upstream.status === 429 || upstream.status === 529;
					const providerDelay = busy || upstream.status === 503
						? retryAfterSeconds(upstream.headers.get("retry-after"))
						: undefined;
					const delay = providerDelay ?? (busy ? DEFAULT_RETRY_AFTER_SECONDS : undefined);
					return respond({ error: "provider_unavailable" }, 503, delay ? { "Retry-After": String(delay) } : undefined);
				}
				const provider = readProviderResult(await upstream.json());
				if (!provider) return respond({ error: "provider_unavailable" }, 503);
				const { answers, inputTokens } = provider;
				const results = items.map(({ id, title }) => {
					const providerId = uniqueTitles.get(title)!.id;
					if (publicScoring) {
						const negativeProbability = normalWatchScoring.readScore(providerId, answers);
						return negativeProbability === undefined ? { id, status: "unavailable" } : { id, status: "ok", negativeProbability };
					}
					const negativeProbability = readJevProbability(answers[providerId]);
					const contextProbability = readJevProbability(answers[providerId + JEV_CONTEXT_SUFFIX]);
					if (negativeProbability === undefined || contextProbability === undefined) return { id, status: "unavailable" };
					return { id, status: "ok", negativeProbability, contextProbability };
				});
				return respond({ model: JEV_MODEL, rubric: publicScoring ? JEV_NORMAL_WATCH_RUBRIC : JEV_CONTEXT_RUBRIC, results, inputTokens });
			} catch {
				return respond({ error: "provider_unavailable" }, 503);
			}
		},
	};
}

export default createWorker();
