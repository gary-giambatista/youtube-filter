import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { evaluateHoldout, mergeReviews } from "../eval/holdout.ts";
import { HOLDOUT_SCHEMA } from "../src/shared/holdout.ts";
import { JEV_MODEL } from "../src/shared/jev.ts";

const reviews = [
	{ name: "first.json", items: [
		{ title: "A camera review", label: "keep" },
		{ title: "Disputed headline", label: "flag" },
	] },
	{ name: "second.json", items: [
		{ title: "a camera   review", label: "keep" },
		{ title: "Disputed headline", label: "keep" },
		{ title: "Z hostile headline", label: "flag" },
	] },
];

test("review merging counts agreements once and tracks disagreements by source row", () => {
	const result = mergeReviews(reviews);
	assert.deepEqual(result.items, [{ title: "A camera review", label: "keep" }, { title: "Z hostile headline", label: "flag" }]);
	assert.equal(result.sample.matchingLabelsCollapsed, 1);
	assert.deepEqual(result.sample.conflicts, [{ title: "Disputed headline", labels: [
		{ file: 1, row: 2, label: "flag" }, { file: 2, row: 2, label: "keep" },
	] }]);
	assert.deepEqual(result.sources[0], [{ file: 1, row: 1, label: "keep" }, { file: 2, row: 1, label: "keep" }]);
	assert.equal(result.sample.fingerprint, mergeReviews(reviews.toReversed()).sample.fingerprint);
});

test("prepare reports sample counts and conflicts without a TypeSafe key", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "youfilter-holdout-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const paths = await Promise.all(reviews.map(async ({ name, items }) => {
		const path = join(directory, name);
		await writeFile(path, JSON.stringify({ schema: HOLDOUT_SCHEMA, items }));
		return path;
	}));
	const env = { ...process.env };
	delete env.TYPESAFE_API_KEY;
	const { stdout } = await promisify(execFile)(process.execPath, ["eval/holdout.ts", "--prepare", ...paths], { env });
	const report = JSON.parse(stdout);
	assert.equal(report.canBenchmark, true);
	assert.equal(report.plannedRequests, 4);
	assert.equal(report.sample.conflicts.length, 1);
});

test("the holdout gate uses both batch orders and excludes disputed titles from Jev", async () => {
	const requests = [];
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		retry: { maxRetries: 0 },
		fetch: async (_input, init) => {
			const { state } = JSON.parse(init.body);
			const titles = Object.entries(state.titles);
			requests.push(titles.length);
			const answers = {};
			for (const [id, title] of titles) {
				assert.notEqual(title, "Disputed headline");
				const negative = title === "Z hostile headline";
				const keepScore = requests.length === 4 ? 0.95 : requests.length === 3 ? 0.86 : 0.1;
				answers[id] = { type: "noul", noul: negative ? 0.89 : keepScore };
				if (!(negative && requests.length === 4)) answers[id + "_context"] = { type: "noul", noul: 0.1 };
			}
			return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: 20, output_tokens: 4 } });
		},
	});
	const report = await evaluateHoldout(client, mergeReviews(reviews), 0);
	assert.deepEqual(requests, [1, 1, 2, 2]);
	assert.deepEqual(report.cutoffs, { negativity: 0.89, context: 0.6 });
	assert.equal(report.baseline.precision, 1);
	assert.deepEqual(report.batched.map(({ seed, gate }) => [seed, gate.passed]), [["a", true], ["b", false]]);
	assert.equal(report.passed, false);
	assert.deepEqual(report.batched[1].gate.checks, { completeAnswers: false, precision: false, falsePositiveRate: false, recall: false });
	assert.deepEqual(report.strengthComparisons.weak.cutoffs, { negativity: 0.95, context: 0.6 });
	assert.equal(report.strengthComparisons.weak.batched[0].truePositive, 0);
	assert.deepEqual(report.strengthComparisons.strong.cutoffs, { negativity: 0.86, context: 0.6 });
	assert.equal(report.strengthComparisons.strong.batched[0].falsePositiveIds.length, 1);
	assert.equal(report.strengthComparisons.strong.batched[0].gate.passed, false);
	assert.deepEqual(report.caseSources.t002, [{ file: 2, row: 3, label: "flag" }]);
});
