import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorker, PilotTitleBudget } from "../worker/index.ts";
import { JEV_MODEL } from "../src/shared/jev.ts";
import { JEV_NORMAL_WATCH_RUBRIC } from "../src/shared/normalWatch.ts";
import { PUBLIC_SCORE_PATH } from "../src/shared/pilot.ts";
import { retryAfterSeconds } from "../src/shared/retryAfter.ts";

const env = { TYPESAFE_API_KEY: "test-provider-key", YOUFILTER_PILOT_TOKEN: "test-pilot-token" };
const noul = (value) => ({ type: "noul", noul: value });
const allowBudget = { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) };

function request(items, token = env.YOUFILTER_PILOT_TOKEN) {
	return new Request("http://localhost/v1/score", {
		method: "POST",
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
		body: JSON.stringify({ items }),
	});
}

test("pilot scores de-duplicated titles, returns by client ID, and leaves incomplete pairs unavailable", async () => {
	let calls = 0;
	const worker = createWorker(async (url, init) => {
		calls++;
		assert.equal(url, "https://api.typesafe.ai/v1/systemone");
		assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
			authorization: `Bearer ${env.TYPESAFE_API_KEY}`, "content-type": "application/json",
		});
		const { state, questions } = JSON.parse(init.body);
		assert.deepEqual(state, { titles: { a: "Headline A", c: "Headline C" } });
		assert.deepEqual(Object.keys(questions), ["a", "c", "a_context", "c_context"]);
		return Response.json({
			model: JEV_MODEL,
			answers: { c: noul(0.9), a_context: noul(0.2), a: noul(0.95) },
			usage: { input_tokens: 123, output_tokens: 12 },
		});
	});
	const incoming = request([
		{ id: "a", title: "Headline A", videoUrl: "https://www.youtube.com/watch?v=11111111111" },
		{ id: "b", title: " Headline A " },
		{ id: "c", title: "Headline C" },
	]);
	incoming.headers.set("cookie", "test=browser-cookie");
	incoming.headers.set("referer", "https://www.youtube.com/");
	const response = await worker.fetch(incoming, env);
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("cache-control"), "no-store");
	assert.deepEqual(await response.json(), {
		model: JEV_MODEL,
		rubric: "negativity-context-v1",
		inputTokens: 123,
		results: [
			{ id: "a", status: "ok", negativeProbability: 0.95, contextProbability: 0.2 },
			{ id: "b", status: "ok", negativeProbability: 0.95, contextProbability: 0.2 },
			{ id: "c", status: "unavailable" },
		],
	});
	assert.equal(calls, 1);
});

test("the Worker treats a provider redirect as unavailable without forwarding the request or redirect URL", async () => {
	let calls = 0;
	const worker = createWorker(async (url, init) => {
		calls++;
		assert.equal(url, "https://api.typesafe.ai/v1/systemone");
		assert.equal(init.redirect, "manual");
		return Response.redirect("https://example.invalid/redirect-target", 307);
	});
	const response = await worker.fetch(request([{ id: "a", title: "Example" }]), env);
	assert.equal(calls, 1);
	assert.equal(response.status, 503);
	assert.equal(response.headers.get("location"), null);
	assert.deepEqual(await response.json(), { error: "provider_unavailable" });
});

test("pilot rejects bad authorization and invalid batches before contacting the provider", async () => {
	let calls = 0;
	const worker = createWorker(async () => { calls++; return Response.json({}); });
	const sample = { id: "t1", title: "Example" };
	assert.equal((await worker.fetch(request([sample], "wrong-token"), env)).status, 401);
	assert.equal((await worker.fetch(request([sample]), {})).status, 503);
	assert.equal((await worker.fetch(request([sample, sample]), env)).status, 400);
	const oversizedBatch = Array.from({ length: 17 }, (_, index) => ({ id: String(index), title: "Example" }));
	assert.equal((await worker.fetch(request(oversizedBatch), env)).status, 400);
	assert.equal((await worker.fetch(request([{ ...sample, title: "x".repeat(17_000) }]), env)).status, 413);
	assert.equal(calls, 0);
});

test("hosted pilot checks its batch allowance after authentication and before Jev", async () => {
	const sample = { id: "t1", title: "Example" };
	const token = "long-hosted-pilot-credential-used-only-for-testing";
	let limitChecks = 0;
	const hosted = {
		...env,
		HOSTED_PILOT: "1",
		YOUFILTER_PILOT_TOKEN: token,
		PILOT_TITLE_BUDGET: allowBudget,
		PILOT_RATE_LIMITER: {
			async limit({ key }) {
				assert.equal(key, "youfilter-scoring-pilot");
				return { success: ++limitChecks === 1 };
			},
		},
	};
	let requests = 0;
	const worker = createWorker(async () => {
		requests++;
		return Response.json({ model: JEV_MODEL, answers: { t1: noul(0.9), t1_context: noul(0.2) } });
	});
	assert.equal((await worker.fetch(request([sample], token), { ...hosted, PILOT_RATE_LIMITER: undefined })).status, 503);
	assert.equal((await worker.fetch(request([sample], token), { ...hosted, PILOT_TITLE_BUDGET: undefined })).status, 503);
	assert.equal((await worker.fetch(request([sample], "short"), { ...hosted, YOUFILTER_PILOT_TOKEN: "short" })).status, 503);
	assert.equal((await worker.fetch(request([sample], "wrong"), hosted)).status, 401);
	assert.equal((await worker.fetch(request([sample, sample], token), hosted)).status, 400);
	assert.equal(limitChecks, 0);
	assert.equal((await worker.fetch(request([sample], token), hosted)).status, 200);
	const limited = await worker.fetch(request([sample], token), hosted);
	assert.equal(limited.status, 429);
	assert.equal(limited.headers.get("retry-after"), "60");
	assert.equal(limitChecks, 2);
	assert.equal(requests, 1);
});

test("public scoring bypasses Jev until enabled with a limiter and a shared reservation", async () => {
	const checks = [];
	const counts = [];
	let providerCalls = 0;
	const worker = createWorker(async (_url, init) => {
		providerCalls++;
		assert.deepEqual(Object.fromEntries(new Headers(init.headers)), {
			authorization: "Bearer test-provider-key", "content-type": "application/json",
		});
		const { state, questions } = JSON.parse(init.body);
		assert.deepEqual(state, { titles: { one: "Example", three: "Missing subject score" } });
		assert.deepEqual(Object.keys(questions), ["one", "three", "one_topic", "three_topic"]);
		assert.equal(questions.one_topic.type, "choice");
		return Response.json({ model: JEV_MODEL, answers: {
			one: noul(0.30), one_topic: { type: "choice", probabilities: {
				distressing_subject: 0.84, explanatory_context: 0.10, ordinary_or_unclear: 0.06,
			} }, three: noul(0.99),
		} });
	});
	const publicEnv = {
		SCORING_MODE: "public", PUBLIC_SCORING_ENABLED: "1", TYPESAFE_API_KEY: env.TYPESAFE_API_KEY,
		PUBLIC_RATE_LIMITER: { async limit({ key }) {
			checks.push(key);
			return { success: key !== "192.0.2.30" };
		} },
		PUBLIC_TITLE_BUDGET: { getByName(name) {
			assert.equal(name, "global");
			return { async fetch(reservation) {
				counts.push(await reservation.text());
				return counts.length === 1 ? new Response(null, { status: 204 })
					: new Response(null, { status: 429, headers: { "Retry-After": "90" } });
			} };
		} },
	};
	const items = [{ id: "one", title: "Example" }, { id: "two", title: " Example " }, { id: "three", title: "Missing subject score" }];
	const publicRequest = (ip = "192.0.2.10", body = items) => new Request(`https://public.example.com${PUBLIC_SCORE_PATH}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "X-Forwarded-For": "192.0.2.99", ...(ip && { "CF-Connecting-IP": ip }) },
		body: JSON.stringify({ items: body }),
	});
	assert.equal((await worker.fetch(publicRequest(), env)).status, 404);
	assert.equal((await worker.fetch(request(items), publicEnv)).status, 404);
	const paused = await worker.fetch(publicRequest(), { ...publicEnv, PUBLIC_SCORING_ENABLED: undefined });
	assert.equal(paused.status, 503);
	assert.equal(paused.headers.get("retry-after"), "60");
	assert.deepEqual(await paused.json(), { error: "scoring_paused" });
	assert.equal((await worker.fetch(publicRequest(), { ...publicEnv, PUBLIC_RATE_LIMITER: undefined })).status, 503);
	assert.equal((await worker.fetch(publicRequest(), { ...publicEnv, PUBLIC_TITLE_BUDGET: undefined })).status, 503);
	assert.equal((await worker.fetch(publicRequest(""), publicEnv)).status, 503);
	assert.equal((await worker.fetch(publicRequest("192.0.2.10", [items[0], items[0]]), publicEnv)).status, 400);
	assert.deepEqual(checks, []);
	assert.deepEqual(counts, []);
	assert.equal(providerCalls, 0);

	const response = await worker.fetch(publicRequest(), publicEnv);
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.equal(body.rubric, JEV_NORMAL_WATCH_RUBRIC);
	assert.deepEqual(body.results, [
		{ id: "one", status: "ok", negativeProbability: 0.84 },
		{ id: "two", status: "ok", negativeProbability: 0.84 },
		{ id: "three", status: "unavailable" },
	]);
	const limited = await worker.fetch(publicRequest("192.0.2.30"), publicEnv);
	assert.equal(limited.status, 429);
	assert.deepEqual(await limited.json(), { error: "rate_limited" });
	const exhausted = await worker.fetch(publicRequest("192.0.2.20"), publicEnv);
	assert.equal(exhausted.status, 429);
	assert.equal(exhausted.headers.get("retry-after"), "90");
	assert.deepEqual(await exhausted.json(), { error: "daily_title_limit" });
	assert.deepEqual(checks, ["192.0.2.10", "192.0.2.30", "192.0.2.20"]);
	assert.deepEqual(counts, ["2", "2"]);
	assert.equal(providerCalls, 1);
});

test("the hosted budget receives only the deduplicated count and controls new provider attempts", async () => {
	const token = "long-hosted-pilot-credential-used-only-for-testing";
	const counts = [];
	const hosted = {
		...env, HOSTED_PILOT: "1", YOUFILTER_PILOT_TOKEN: token,
		PILOT_RATE_LIMITER: { async limit() { return { success: true }; } },
		PILOT_TITLE_BUDGET: {
			getByName(name) {
				assert.equal(name, "global");
				return { async fetch(reservation) {
					counts.push(await reservation.text());
					if (counts.length === 1) return new Response(null, { status: 204 });
					if (counts.length === 2) return new Response(null, { status: 429, headers: { "Retry-After": "120" } });
					throw new Error("Budget storage is unavailable");
				} };
			},
		},
	};
	let providerCalls = 0;
	const worker = createWorker(async () => { providerCalls++; return new Response(null, { status: 500 }); });
	const items = [{ id: "one", title: "Example" }, { id: "two", title: "Example " }];
	assert.equal((await worker.fetch(request(items, "wrong"), hosted)).status, 401);
	assert.equal((await worker.fetch(request([items[0], items[0]], token), hosted)).status, 400);
	assert.equal(providerCalls, 0);
	assert.deepEqual(await (await worker.fetch(request(items, token), hosted)).json(), { error: "provider_unavailable" });
	const denied = await worker.fetch(request(items, token), hosted);
	assert.equal(denied.status, 429);
	assert.equal(denied.headers.get("retry-after"), "120");
	assert.deepEqual(await denied.json(), { error: "daily_title_limit" });
	assert.deepEqual(await (await worker.fetch(request(items, token), hosted)).json(), { error: "unavailable" });
	assert.deepEqual(counts, ["1", "1", "1"]);
	assert.equal(providerCalls, 1);
});

test("the title budget persists counts, limits concurrent reservations, and resets at midnight UTC", async (t) => {
	let now = Date.UTC(2026, 11, 4, 23, 59, 58, 500);
	t.mock.method(Date, "now", () => now);
	const kv = new Map();
	const state = { storage: { kv: { get: kv.get.bind(kv), put: kv.set.bind(kv) }, transactionSync: (update) => update() } };
	const budget = () => new PilotTitleBudget(state, { PILOT_DAILY_TITLE_LIMIT: "16" });
	const reserve = (object, count) => object.fetch(new Request("https://budget.internal/reserve", { method: "POST", body: String(count) }));
	const object = budget();
	const responses = await Promise.all(Array.from({ length: 5 }, () => reserve(object, 4)));
	assert.deepEqual(responses.map(({ status }) => status).sort(), [204, 204, 204, 204, 429]);
	const limited = await reserve(budget(), 1);
	assert.equal(limited.status, 429);
	assert.equal(limited.headers.get("retry-after"), "2");
	assert.equal((await reserve(object, 17)).status, 400);
	now += 1_500;
	assert.equal((await reserve(object, 16)).status, 204);
	assert.equal((await reserve(object, 1)).status, 429);
	assert.equal(kv.size, 1);
});

test("pausing hosted scoring preserves authentication and bypasses the limiter and Jev", async () => {
	const items = [{ id: "t1", title: "Example" }];
	const token = "long-hosted-pilot-credential-used-only-for-testing";
	let limiterCalls = 0;
	let providerCalls = 0;
	const hosted = {
		...env,
		HOSTED_PILOT: "1",
		YOUFILTER_PILOT_TOKEN: token,
		PILOT_TITLE_BUDGET: allowBudget,
		PILOT_RATE_LIMITER: { async limit() { limiterCalls++; return { success: true }; } },
	};
	const worker = createWorker(async () => {
		providerCalls++;
		return Response.json({ model: JEV_MODEL, answers: { t1: noul(0.9), t1_context: noul(0.2) } });
	});
	const paused = { ...hosted, PILOT_SCORING_PAUSED: "1" };
	assert.equal((await worker.fetch(request(items, "wrong"), paused)).status, 401);
	const result = await worker.fetch(request(items, token), paused);
	assert.equal(result.status, 503);
	assert.equal(result.headers.get("retry-after"), "60");
	assert.equal(result.headers.get("cache-control"), "no-store");
	assert.deepEqual(await result.json(), { error: "scoring_paused" });
	assert.equal(limiterCalls, 0);
	assert.equal(providerCalls, 0);
	assert.equal((await worker.fetch(request(items, token), { ...hosted, PILOT_SCORING_PAUSED: "0" })).status, 200);
	assert.equal(limiterCalls, 1);
	assert.equal(providerCalls, 1);
});

test("pilot preserves provider cooldown without exposing the provider response", async () => {
	const worker = createWorker(async () => new Response("provider-specific error", { status: 429, headers: { "Retry-After": "9" } }));
	const response = await worker.fetch(request([{ id: "t1", title: "Example" }]), env);
	assert.equal(response.status, 503);
	assert.equal(response.headers.get("retry-after"), "9");
	assert.deepEqual(await response.json(), { error: "provider_unavailable" });
});

test("pilot supplies a cooldown for rate limits and overload without a usable header", async () => {
	const sample = [{ id: "t1", title: "Example" }];
	for (const [status, retryAfter, expected] of [[429, "invalid", "3"], [529, null, "3"], [529, "2.5", "3"], [503, "8", "8"], [401, "40", null]]) {
		const headers = retryAfter ? { "Retry-After": retryAfter } : {};
		let calls = 0;
		const worker = createWorker(async () => {
			calls++;
			return new Response(null, { status, headers });
		});
		const response = await worker.fetch(request(sample), env);
		assert.equal(response.status, 503);
		assert.equal(response.headers.get("retry-after"), expected);
		assert.equal(calls, 1);
	}
});

test("retry delay accepts an HTTP date and rejects invalid or overflowing hints", () => {
	const now = Date.UTC(2026, 10, 30, 15, 1, 5);
	assert.equal(retryAfterSeconds("Mon, 30 Nov 2026 15:01:12 GMT", now), 7);
	assert.equal(retryAfterSeconds("Mon Nov 30 15:01:12 2026", now), 7);
	assert.equal(retryAfterSeconds("Mon, 30 Nov 2026 15:00:00 GMT", now), 1);
	assert.equal(retryAfterSeconds("0", now), 1);
	assert.equal(retryAfterSeconds("junk 30", now), undefined);
	assert.equal(retryAfterSeconds("99999999999999999999999999999", now), undefined);
});
