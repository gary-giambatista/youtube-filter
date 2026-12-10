import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_readConfig } from "wrangler";
import { JEV_MODEL } from "../src/shared/jev.ts";
import { JEV_NORMAL_WATCH_RUBRIC } from "../src/shared/normalWatch.ts";
import { PILOT_BATCH_SIZE, PILOT_DAILY_LIMIT_ERROR, PILOT_SCORE_PATH, PUBLIC_SCORE_PATH, readPilotRows } from "../src/shared/pilot.ts";

const { convertV4MiniflareOptions, Miniflare, Response } = createRequire(import.meta.resolve("wrangler"))("miniflare");
const configPath = fileURLToPath(new URL("./wrangler.jsonc", import.meta.url));
const publicScoring = process.argv.includes("--public");
const environment = publicScoring ? "public" : "pilot";
const prefix = publicScoring ? "PUBLIC" : "PILOT";
const config = unstable_readConfig({ config: configPath, env: environment });
const budget = config.durable_objects.bindings.find(({ name }) => name === `${prefix}_TITLE_BUDGET`);
const rateLimit = config.ratelimits.find(({ name }) => name === `${prefix}_RATE_LIMITER`);
assert.ok(budget && rateLimit, "The hosted profile needs both budget and rate-limit bindings.");
assert.equal(config.exports[budget.class_name]?.storage, "sqlite", "The title counter should use SQLite.");
if (publicScoring) {
	assert.equal(config.vars.SCORING_MODE, "public");
	assert.equal(config.vars.PUBLIC_SCORING_ENABLED, "0");
	assert.equal(config.vars.PUBLIC_DAILY_TITLE_LIMIT, "512");
	assert.equal(config.workers_dev, true);
	assert.equal(config.routes?.length ?? 0, 0);
} else {
	assert.equal(config.vars.HOSTED_PILOT, "1");
}
assert.equal(config.preview_urls, false);
assert.equal(config.observability?.logs?.invocation_logs, false);
assert.equal(config.observability?.traces?.enabled, false);

const token = randomBytes(32).toString("hex");
const providerKey = "local-budget-fixture-key";
const items = ["First", "Second", "Third", "Fourth", " First "].map((title, index) => ({ id: `t${index + 1}`, title }));
let providerCalls = 0;
let titleEvaluations = 0;
const store = await mkdtemp(join(tmpdir(), "youfilter-budget-"));
let runtime;

async function startRuntime(paused) {
	await runtime?.dispose();
	const scriptName = basename(config.main, extname(config.main)) + ".js";
	runtime = new Miniflare(convertV4MiniflareOptions({
		resourcePersistencePath: store,
		cf: false,
		workers: [{
			name: config.name,
			modules: true,
			scriptPath: fileURLToPath(new URL(`../output/worker-${environment}/${scriptName}`, import.meta.url)),
			compatibilityDate: config.compatibility_date,
			compatibilityFlags: config.compatibility_flags,
			durableObjects: { [budget.name]: { className: budget.class_name, useSQLite: true } },
			ratelimits: { [rateLimit.name]: { namespace_id: rateLimit.namespace_id, simple: rateLimit.simple } },
			bindings: {
				...config.vars,
				[`${prefix}_DAILY_TITLE_LIMIT`]: String(PILOT_BATCH_SIZE),
				...(publicScoring ? { PUBLIC_SCORING_ENABLED: paused ? "0" : "1" }
					: { PILOT_SCORING_PAUSED: paused ? "1" : "0", YOUFILTER_PILOT_TOKEN: token }),
				TYPESAFE_API_KEY: providerKey,
			},
			async outboundService(request) {
				assert.equal(request.url, "https://api.typesafe.ai/v1/systemone");
				assert.equal(request.headers.get("authorization"), `Bearer ${providerKey}`);
				const { questions, state } = await request.json();
				assert.deepEqual(Object.values(state.titles), ["First", "Second", "Third", "Fourth"]);
				assert.equal(Object.keys(questions).length, 8);
				titleEvaluations += Object.keys(state.titles).length;
				if (++providerCalls === 1) return new Response(null, { status: 500 });
				const answers = Object.fromEntries(Object.entries(questions).map(([id, question]) => [id, question.type === "choice"
					? { type: "choice", probabilities: { distressing_subject: 0.4, explanatory_context: 0.3, ordinary_or_unclear: 0.3 } }
					: { type: "noul", noul: 0.4 }]));
				return Response.json({ model: JEV_MODEL, answers });
			},
		}],
	}));
}

function score(credential = token) {
	return runtime.dispatchFetch("https://worker-local.example" + (publicScoring ? PUBLIC_SCORE_PATH : PILOT_SCORE_PATH), {
		method: "POST",
		headers: { "Content-Type": "application/json",
			...(publicScoring ? { "CF-Connecting-IP": "192.0.2.10" } : { Authorization: `Bearer ${credential}` }) },
		body: JSON.stringify({ items }),
	});
}

async function assertDailyLimit(response) {
	assert.equal(response.status, 429);
	assert.deepEqual(await response.json(), { error: PILOT_DAILY_LIMIT_ERROR });
	const untilReset = Number(response.headers.get("retry-after"));
	assert.ok(Number.isInteger(untilReset) && untilReset >= 1 && untilReset <= 86_400, "Expected a retry delay until midnight UTC.");
}

try {
	await startRuntime(true);
	if (!publicScoring) {
		const unauthorized = await score("invalid");
		assert.equal(unauthorized.status, 401);
		assert.deepEqual(await unauthorized.json(), { error: "unauthorized" });
	}
	const paused = await score();
	assert.equal(paused.status, 503);
	assert.equal(paused.headers.get("retry-after"), "60");
	assert.deepEqual(await paused.json(), { error: "scoring_paused" });
	assert.equal(providerCalls, 0);

	await startRuntime(false);
	const concurrentBatches = 5;
	const responses = await Promise.all(Array.from({ length: concurrentBatches }, () => score()));
	assert.deepEqual(responses.map(({ status }) => status).sort(), [200, 200, 200, 429, 503]);
	for (const response of responses) {
		if (response.status === 429) await assertDailyLimit(response);
		else if (response.status === 503) assert.deepEqual(await response.json(), { error: "provider_unavailable" });
		else assert.ok(readPilotRows(await response.json(), items, publicScoring ? JEV_NORMAL_WATCH_RUBRIC : undefined)?.every(({ score }) => score));
	}
	assert.equal(providerCalls, 4);
	assert.equal(titleEvaluations, PILOT_BATCH_SIZE);

	await startRuntime(false);
	await assertDailyLimit(await score());
	assert.equal(providerCalls, 4);
	console.log(`${environment} budget smoke passed with mock Jev. ${concurrentBatches} concurrent batches used ${titleEvaluations} title evaluations across ${providerCalls} provider attempts. The paused and exhausted Worker sent no provider requests.`);
} finally {
	try {
		await runtime?.dispose();
	} finally {
		await rm(store, { recursive: true, force: true });
	}
}
