import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { hostedScoringOrigin, isPilotToken, PILOT_SCORE_PATH, readPilotRows } from "../src/shared/pilot.ts";

const expectPaused = process.argv.includes("--expect-paused");

async function smoke(fetchWorker, origin, token) {
	const items = [
		{ id: "t1", title: "A beginner’s guide to caring for orchids" },
		{ id: "t2", title: "Those pathetic losers deserve to be mocked" },
		{ id: "t3", title: "A beginner’s guide to caring for orchids" },
		{ id: "t4", title: "My worst defeat in a chess tournament" },
	];
	const call = (credential) => fetchWorker(origin + PILOT_SCORE_PATH, {
		method: "POST",
		headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
		body: JSON.stringify({ items }),
		redirect: "error",
		signal: AbortSignal.timeout(10_000),
	});
	assert.equal((await call("invalid")).status, 401);
	const response = await call(token);
	if (expectPaused) {
		assert.equal(response.status, 503);
		assert.equal(response.headers.get("retry-after"), "60");
		assert.deepEqual(await response.json(), { error: "scoring_paused" });
		console.log("The Worker rejected an invalid token and returned a 60-second scoring pause to an authenticated client.");
		return;
	}
	assert.equal(response.status, 200);
	const payload = await response.json();
	const rows = readPilotRows(payload, items);
	assert.ok(rows?.every(({ score }) => score), "Expected both scores for all four IDs");
	assert.deepEqual(payload.results.map(({ id }) => id), items.map(({ id }) => id));
	assert.deepEqual(rows[0].score, rows[2].score);
	console.log("The Worker rejected an invalid token and returned both Jev scores for all four IDs.");
}

if (process.argv.includes("--hosted")) {
	const origin = hostedScoringOrigin(process.env.YOUFILTER_PILOT_ORIGIN, "YOUFILTER_PILOT_ORIGIN");
	const token = process.env.YOUFILTER_PILOT_TOKEN;
	if (!isPilotToken(token) || token.length < 32) throw new Error("Set the hosted YOUFILTER_PILOT_TOKEN in .env.pilot.local.");
	await smoke(fetch, origin, token);
} else {
	const key = expectPaused ? "" : process.env.TYPESAFE_API_KEY;
	if (!expectPaused && !key) throw new Error("Set TYPESAFE_API_KEY in .env.local to run the live Worker smoke test.");
	const token = randomBytes(32).toString("hex");
	const { createTestHarness } = await import("wrangler");
	const harness = createTestHarness({
		workers: [{
			configPath: "worker/wrangler.jsonc",
			vars: expectPaused ? { PILOT_SCORING_PAUSED: "1" } : undefined,
			secrets: { TYPESAFE_API_KEY: key, YOUFILTER_PILOT_TOKEN: token },
		}],
	});
	try {
		await harness.listen();
		const worker = harness.getWorker();
		await smoke((url, init) => worker.fetch(url, init), "http://youfilter.local", token);
	} finally {
		await harness.close();
	}
}
