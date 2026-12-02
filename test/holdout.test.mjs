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

test("prepare reports sample counts, conflicts, and prior-title exclusions without a TypeSafe key", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "youfilter-holdout-test-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const paths = await Promise.all(reviews.map(async ({ name, items }) => {
		const path = join(directory, name);
		await writeFile(path, JSON.stringify({ schema: HOLDOUT_SCHEMA, items }));
		return path;
	}));
	const env = { ...process.env };
	delete env.TYPESAFE_API_KEY;
	const run = (...flags) => promisify(execFile)(process.execPath, ["eval/holdout.ts", ...flags, ...paths], { env });
	const report = JSON.parse((await run("--prepare")).stdout);
	assert.equal(report.rubric, "negativity-context-v1");
	assert.equal(report.canBenchmark, true);
	assert.equal(report.plannedRequests, 4);
	assert.equal(report.sample.conflicts.length, 1);

	const tsv = join(directory, "development.tsv");
	const json = join(directory, "old-review.json");
	await writeFile(tsv, "calibration\tkeep\t A CAMERA REVIEW  \n");
	await writeFile(json, JSON.stringify({ schema: HOLDOUT_SCHEMA, items: [{ title: "disputed headline", label: "keep" }] }));
	const flags = ["--exclude", tsv, "--exclude", json];
	const fresh = JSON.parse((await run("--prepare", "--rubric", "negativity-context-v2", ...flags)).stdout);
	assert.equal(fresh.rubric, "negativity-context-v2");
	assert.equal(fresh.canBenchmark, false);
	assert.equal(fresh.plannedRequests, 0);
	assert.equal(fresh.sample.keep, 0);
	assert.equal(fresh.sample.flag, 1);
	assert.deepEqual(fresh.sample.conflicts, []);
	assert.deepEqual(fresh.sample.exclusionFiles, ["development.tsv", "old-review.json"]);
	assert.deepEqual(fresh.sample.excluded, [
		[{ file: 1, row: 1, label: "keep" }, { file: 2, row: 1, label: "keep" }],
		[{ file: 1, row: 2, label: "flag" }, { file: 2, row: 2, label: "keep" }],
	]);
	assert.notEqual(fresh.sample.fingerprint, report.sample.fingerprint);
	await assert.rejects(run(...flags), /sample needs both Keep and Flag labels/);
	await assert.rejects(run("--prepare", "--rubric", "negativity-choice-v1"), /for --rubric/);
});

test("the holdout gate uses both batch orders and excludes disputed and previously reviewed titles from Jev", async () => {
	const requests = [];
	let questionsSeen;
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		retry: { maxRetries: 0 },
		fetch: async (_input, init) => {
			const { state, questions } = JSON.parse(init.body);
			questionsSeen = questions;
			const titles = Object.entries(state.titles);
			requests.push(titles.length);
			const answers = {};
			for (const [id, title] of titles) {
				assert.notEqual(title, "Disputed headline");
				assert.notEqual(title, "Previously reviewed title");
				const negative = title === "Z hostile headline";
				const keepScore = requests.length === 4 ? 0.95 : requests.length === 3 ? 0.86 : 0.1;
				answers[id] = { type: "noul", noul: negative ? 0.89 : keepScore };
				if (!(negative && requests.length === 4)) answers[id + "_context"] = { type: "noul", noul: 0.1 };
			}
			return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: 20, output_tokens: 4 } });
		},
	});
	const oldReview = { name: "old.json", items: [{ title: "Previously reviewed title", label: "keep" }] };
	const prepared = mergeReviews([...reviews, oldReview], new Set(["previously reviewed title"]));
	const report = await evaluateHoldout(client, prepared, 0);
	assert.equal(report.rubric, "negativity-context-v1");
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

	requests.length = 0;
	const candidate = await evaluateHoldout(client, prepared, 0, "negativity-context-v2");
	assert.equal(candidate.rubric, "negativity-context-v2");
	assert.deepEqual(requests, [1, 1, 2, 2]);
	assert.match(questionsSeen.t002.instructions, /main reason to click/);
	assert.match(questionsSeen.t002_context.instructions, /primarily offer concrete information/);
	assert.deepEqual(candidate.batched[1].missingIds, ["t002"]);
});
