import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestHarness } from "wrangler";

const key = process.env.TYPESAFE_API_KEY;
if (!key) throw new Error("Set TYPESAFE_API_KEY in .env.local to run the live Worker smoke test.");
const token = randomBytes(32).toString("hex");
const harness = createTestHarness({
	workers: [{
		configPath: "worker/wrangler.jsonc",
		secrets: { TYPESAFE_API_KEY: key, YOUFILTER_PILOT_TOKEN: token },
	}],
});

try {
	await harness.listen();
	const worker = harness.getWorker();
	const items = [
		{ id: "t1", title: "A beginner’s guide to caring for orchids" },
		{ id: "t2", title: "Those pathetic losers deserve to be mocked" },
		{ id: "t3", title: "A beginner’s guide to caring for orchids" },
		{ id: "t4", title: "My worst defeat in a chess tournament" },
	];
	const call = (credential) => worker.fetch("http://youfilter.local/v1/score", {
		method: "POST",
		headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json" },
		body: JSON.stringify({ items }),
	});
	assert.equal((await call("invalid")).status, 401);
	const response = await call(token);
	assert.equal(response.status, 200);
	const { results } = await response.json();
	assert.deepEqual(results.map(({ id }) => id), items.map(({ id }) => id));
	assert.ok(results.every((item) => item.status === "ok"
		&& typeof item.negativeProbability === "number" && typeof item.contextProbability === "number"));
	assert.equal(results[0].negativeProbability, results[2].negativeProbability);
	assert.equal(results[0].contextProbability, results[2].contextProbability);
	console.log("The local Worker rejected an invalid token and returned both Jev scores for all four IDs.");
} finally {
	await harness.close();
}
