import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { evaluateHoldout, mergeReviews, prepareReviews } from "../eval/holdout.ts";
import { renderReviewPacket } from "../eval/reviewPacket.ts";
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
	const explicitFraming = JSON.parse((await run("--prepare", "--rubric", "negativity-choice-v2")).stdout);
	assert.equal(explicitFraming.rubric, "negativity-choice-v2");
	assert.equal(explicitFraming.plannedRequests, 4);
	const singleQuestionPlan = JSON.parse((await run("--prepare", "--single-question-candidate")).stdout);
	assert.deepEqual(singleQuestionPlan.candidate, { rubric: "single-question", cutoff: 0.86 });
	assert.deepEqual(singleQuestionPlan.cutoffs, { negativity: 0.89, context: 0.6 });
	assert.equal(singleQuestionPlan.plannedRequests, 4);
	const normalTopicsPlan = JSON.parse((await run("--prepare", "--normal-topics-candidate")).stdout);
	assert.deepEqual(normalTopicsPlan.candidate, { rubric: "normal-topics", cutoff: 0.83 });
	assert.equal(normalTopicsPlan.plannedRequests, 4);
	await assert.rejects(run("--prepare", "--normal-topics-candidate", "--single-question-candidate"), /Choose one flag review option/);
	const normalWatchPlan = JSON.parse((await run("--prepare", "--normal-candidate", "normal-watch")).stdout);
	assert.deepEqual(normalWatchPlan.candidate, { rubric: "normal-watch", cutoff: 0.83 });
	assert.equal(normalWatchPlan.plannedRequests, 4);
	await assert.rejects(run("--prepare", "--normal-candidate", "unknown"), /Use one of.*normal-watch/);
	const confirmationPlan = JSON.parse((await run("--prepare", "--confirm-borderline")).stdout);
	assert.equal(confirmationPlan.plannedRequests, 4);
	assert.equal(confirmationPlan.maximumConfirmationRequests, 2);
	const contextReviewPlan = JSON.parse((await run("--prepare", "--review-borderline-context")).stdout);
	assert.equal(contextReviewPlan.maximumContextReviewRequests, 2);
	const allFlagPlan = JSON.parse((await run("--prepare", "--review-all-flags")).stdout);
	assert.equal(allFlagPlan.maximumAllFlagReviewRequests, 2);
	const conflictPlan = JSON.parse((await run("--prepare", "--review-context-conflicts")).stdout);
	assert.equal(conflictPlan.plannedRequests, 4);
	assert.equal(conflictPlan.maximumContextConflictReviewRequests, 4);
	const bundledPlan = JSON.parse((await run("--prepare", "--review-bundled")).stdout);
	assert.equal(bundledPlan.plannedRequests, 4);
	assert.equal(bundledPlan.maximumBundledReviewRequests, 2);
	const compactPlan = JSON.parse((await run("--prepare", "--review-compact")).stdout);
	assert.equal(compactPlan.plannedRequests, 4);
	assert.equal(compactPlan.maximumBundledReviewRequests, 2);
	assert.equal(compactPlan.reviewVariant, "compact");
	const perFeedPlan = JSON.parse((await run("--prepare", "--review-feed-batches")).stdout);
	assert.equal(perFeedPlan.maximumBundledReviewRequests, 2);
	assert.equal(perFeedPlan.reviewGrouping, "feed-batches");
	const pairedPlan = JSON.parse((await run("--prepare", "--review-feed-batches", "--pool-adjacent")).stdout);
	assert.equal(pairedPlan.maximumBundledReviewRequests, 2);
	assert.equal(pairedPlan.reviewGrouping, "paired-feed-batches");
	const comparisonPlan = JSON.parse((await run("--prepare", "--compare-review-groupings")).stdout);
	assert.equal(comparisonPlan.plannedRequests, 4);
	assert.equal(comparisonPlan.maximumBundledReviewRequests, 6);
	assert.deepEqual(comparisonPlan.reviewGroupings, ["pooled", "feed-batches", "paired-feed-batches"]);
	await assert.rejects(run("--prepare", "--confirm-borderline", "--review-borderline-context"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-all-flags", "--review-borderline-context"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-all-flags", "--review-context-conflicts"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-context-conflicts", "--rubric", "negativity-choice-v2"), /requires a rubric with a separate context score/);
	await assert.rejects(run("--prepare", "--review-bundled", "--review-context-conflicts"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-bundled", "--rubric", "negativity-choice-v2"), /requires a rubric with a separate context score/);
	await assert.rejects(run("--prepare", "--review-compact", "--review-bundled"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-feed-batches", "--review-compact"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--review-compact", "--pool-adjacent"), /requires --review-feed-batches/);
	await assert.rejects(run("--prepare", "--compare-review-groupings", "--review-compact"), /Choose one flag review option/);
	await assert.rejects(run("--prepare", "--compare-review-groupings", "--rubric", "negativity-context-v3"), /uses negativity-context-v1 as the single-title baseline/);
	await assert.rejects(run("--prepare", "--review-compact", "--rubric", "negativity-context-v3"), /uses negativity-context-v1 as the single-title baseline/);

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

test("packet preflight scopes label exports and reports a request bound before labels exist", async (t) => {
	const directory = await mkdtemp(join(tmpdir(), "youfilter-holdout-packet-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	const packet = join(directory, "fresh.html");
	const corpus = join(directory, "old.tsv");
	const first = join(directory, "partial.json");
	const second = join(directory, "second.json");
	const unrelated = join(directory, "unrelated.json");
	const titles = ["A Camera Review", "A direct insult", "Older headline", "Debatable", "Unlabeled"];
	const labels = (items) => JSON.stringify({ schema: HOLDOUT_SCHEMA, items });
	await Promise.all([
		writeFile(packet, renderReviewPacket(titles, "holdout")),
		writeFile(corpus, "holdout\tkeep\tOLDER HEADLINE\n"),
		writeFile(first, labels([
			{ title: "a camera  review", label: "keep" },
			{ title: "A direct insult", label: "flag" },
			{ title: "Older headline", label: "keep" },
			{ title: "Debatable", label: "keep" },
		])),
		writeFile(second, labels([{ title: "Debatable", label: "flag" }])),
		writeFile(unrelated, labels([{ title: "Unrelated sample", label: "flag" }])),
	]);
	const env = { ...process.env };
	delete env.TYPESAFE_API_KEY;
	const run = (...args) => promisify(execFile)(process.execPath,
		["eval/holdout.ts", "--packet", packet, "--exclude", corpus, "--review-compact", ...args], { env });
	const audit = JSON.parse((await run("--prepare")).stdout);
	assert.equal(audit.model, JEV_MODEL);
	assert.deepEqual(audit.seeds, ["a", "b"]);
	assert.equal(audit.batchSize, 16);
	assert.deepEqual(audit.cutoffs, { negativity: 0.89, context: 0.60, attack: 0.90, keep: 0.70, genericTease: 0.90, rhetoricalAlarm: 0.65 });
	assert.equal(audit.criteria.minimumPrecision, 0.90);
	assert.equal(audit.canBenchmark, false);
	assert.equal(audit.plannedRequests, 0);
	assert.equal(audit.maximumRequestsForFullPacket, 8);
	assert.equal(audit.sample.packet.assigned, 5);
	assert.equal(audit.sample.packet.previouslySeen, 1);
	assert.equal(audit.sample.packet.unlabeled, 4);
	const ready = JSON.parse((await run("--prepare", first, second)).stdout);
	assert.equal(ready.sample.packet.fingerprint, audit.sample.packet.fingerprint);
	assert.equal(ready.sample.packet.unlabeled, 1);
	assert.equal(ready.sample.conflicts.length, 1);
	assert.equal(ready.canBenchmark, true);
	assert.equal(ready.plannedRequests, 4);
	assert.equal(ready.maximumBundledReviewRequests, 2);
	const prepared = await prepareReviews([first, second], [corpus], packet);
	assert.deepEqual(prepared.items, [{ title: "A Camera Review", label: "keep" }, { title: "A direct insult", label: "flag" }]);
	const invalid = JSON.parse((await run("--prepare", first, second, unrelated)).stdout);
	assert.equal(invalid.canBenchmark, false);
	assert.equal(invalid.plannedRequests, 0);
	assert.deepEqual(invalid.sample.packet.outsideAssignment, [{ file: 3, row: 1, label: "flag" }]);
	await assert.rejects(run(first, second, unrelated), /titles outside the supplied review packet/);
});

test("borderline checks leave high-confidence flags alone and apply each review cutoff", async () => {
	const primaryScores = new Map([
		["A neutral title", [0.88, 0.1]], ["B practical guide", [0.92, 0.1]], ["C direct insult", [0.95, 0.1]],
		["D borderline attack", [0.89, 0.1]], ["E ordinary sports title", [0.91, 0.60]],
	]);
	const calls = [];
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		retry: { maxRetries: 0 },
		fetch: async (_input, init) => {
			const { state, questions } = JSON.parse(init.body);
			const titles = Object.entries(state.titles);
			const confirming = Object.values(questions).every(({ instructions }) => instructions.includes("clearly use a targeted"));
			const allFlags = Object.values(questions).every(({ instructions }) => instructions.includes("give a specific reason"));
			const reviewing = allFlags || Object.values(questions).every(({ instructions }) => instructions.includes("clearly offer a factual"));
			const answers = {};
			if (confirming || reviewing) {
				assert.deepEqual(titles.map(([id]) => id).sort(), allFlags ? ["t002", "t003", "t004"] : ["t002", "t004"]);
				assert.equal(Object.keys(questions).length, allFlags ? 3 : 2);
				answers.t002 = { type: "noul", noul: reviewing ? 0.7 : 0.89 };
				if (allFlags) answers.t003 = { type: "noul", noul: 0.1 };
				if (reviewing || calls.at(-1) !== "confirmation") answers.t004 = { type: "noul", noul: reviewing ? 0.69 : 0.9 };
			} else {
				for (const [id, title] of titles) {
					const [negativity, context] = primaryScores.get(title);
					answers[id] = { type: "noul", noul: negativity };
					answers[id + "_context"] = { type: "noul", noul: context };
				}
			}
			calls.push(allFlags ? "all flags" : confirming ? "confirmation" : reviewing ? "context review" : titles.length);
			return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: 12, output_tokens: 3 } });
		},
	});
	const items = [...primaryScores.keys()].map((title) => ({ title, label: /^[CD]/.test(title) ? "flag" : "keep" }));
	const report = await evaluateHoldout(client, mergeReviews([{ name: "sample.json", items }]), 0, undefined, true);
	assert.deepEqual(calls, [1, 1, 1, 1, 1, 5, 5, "confirmation", "confirmation"]);
	assert.deepEqual(report.batched.map(({ falsePositiveIds }) => falsePositiveIds), [["t002"], ["t002"]]);
	const [first, second] = report.borderlineConfirmation.batched;
	assert.equal(first.gate.passed, true);
	assert.equal(first.truePositive, 2);
	assert.deepEqual(first.falsePositiveIds, []);
	assert.equal(first.confirmation.requests, 1);
	assert.equal(second.truePositive, 1);
	assert.deepEqual(second.falsePositiveIds, []);
	assert.deepEqual(second.missingIds, ["t004"]);
	assert.equal(second.gate.checks.completeAnswers, false);
	assert.equal(report.borderlineConfirmation.passed, false);

	calls.length = 0;
	const context = await evaluateHoldout(client, mergeReviews([{ name: "sample.json", items }]), 0, undefined, "keep-context");
	assert.deepEqual(calls, [1, 1, 1, 1, 1, 5, 5, "context review", "context review"]);
	assert.equal(context.borderlineConfirmation, undefined);
	assert.equal(context.borderlineContextReview.passed, true);
	for (const batch of context.borderlineContextReview.batched) {
		assert.deepEqual(batch.falsePositiveIds, []);
		assert.equal(batch.truePositive, 2);
		assert.equal(batch.contextReview.requests, 1);
		assert.deepEqual(batch.contextReview.scores, { t002: 0.7, t004: 0.69 });
	}

	calls.length = 0;
	const allFlags = await evaluateHoldout(client, mergeReviews([{ name: "sample.json", items }]), 0, undefined, "all-flags");
	assert.deepEqual(calls, [1, 1, 1, 1, 1, 5, 5, "all flags", "all flags"]);
	assert.equal(allFlags.allFlagContextReview.passed, true);
	for (const batch of allFlags.allFlagContextReview.batched) {
		assert.deepEqual(batch.contextReview.checkedIds, ["t002", "t003", "t004"]);
		assert.equal(batch.truePositive, 2);
		assert.deepEqual(batch.falsePositiveIds, []);
	}
});

test("context conflict review recovers clear attacks and only rechecks the original flags for keep evidence", async () => {
	const primaryScores = {
		t001: [0.90, 0.15],
		t002: [0.95, 0.60],
		t003: [0.97, 0.80],
		t004: [0.89, 0.59],
		t005: [0.94, 0.62],
	};
	const noul = (score) => ({ type: "noul", noul: score });
	let attackCalls = 0;
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		fetch: async (_input, init) => {
			const { state, questions } = JSON.parse(init.body);
			const ids = Object.keys(state.titles).sort();
			const instructions = questions[ids[0]].instructions;
			let answers = {};
			if (instructions.includes("direct personal insult")) {
				assert.deepEqual(ids, ["t002", "t003"]);
				answers.t003 = noul(0.89);
				if (++attackCalls === 1) answers.t002 = noul(0.90);
			} else if (instructions.includes("give a specific reason")) {
				assert.deepEqual(ids, ["t001", "t004"]);
				answers = { t001: noul(0.70), t004: noul(0.69) };
			} else {
				for (const id of ids) {
					const [negativity, context] = primaryScores[id];
					answers[id] = noul(negativity);
					answers[id + "_context"] = noul(context);
				}
			}
			return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: 12, output_tokens: 3 } });
		},
	});
	const prepared = mergeReviews([{ name: "sample.json", items: [
		{ title: "A practical guide", label: "keep" },
		{ title: "B insulting headline", label: "flag" },
		{ title: "C strongly worded report", label: "keep" },
		{ title: "D direct attack", label: "flag" },
		{ title: "E charged product review", label: "keep" },
	] }]);
	const report = await evaluateHoldout(client, prepared, 0, undefined, "context-conflicts");
	assert.deepEqual(report.batched.map(({ falsePositiveIds, falseNegativeIds }) =>
		[falsePositiveIds, falseNegativeIds]), [[["t001"], ["t002"]], [["t001"], ["t002"]]]);
	const [first, second] = report.contextConflictReview.batched;
	assert.equal(first.truePositive, 2);
	assert.equal(first.gate.passed, true);
	assert.equal(first.totalRequests, 3);
	assert.deepEqual(first.falsePositiveIds, []);
	assert.deepEqual(first.attackReview.checkedIds, ["t002", "t003"]);
	assert.deepEqual(first.contextReview.checkedIds, ["t001", "t004"]);
	assert.deepEqual(second.missingIds, ["t002"]);
	assert.deepEqual(second.falseNegativeIds, ["t002"]);
	assert.equal(second.gate.checks.completeAnswers, false);
	assert.equal(report.contextConflictReview.passed, false);
});

test("bundled review checks both ambiguity answers alongside the appropriate keep or attack question", async () => {
	const primary = {
		t001: [0.91, 0.15], t002: [0.95, 0.60], t003: [0.91, 0.20], t004: [0.89, 0.59],
		t005: [0.94, 0.60], t006: [0.96, 0.61], t007: [0.92, 0.14],
	};
	const reviewed = {
		t001: [0.69, 0.90, 0.64], t002: [0.90, 0.89, 0.64], t003: [0.69, 0.89, 0.65],
		t004: [0.69, 0.89, 0.64], t006: [0.89, 0.01, 0.01], t007: [0.70, 0.01, 0.01],
	};
	const noul = (score) => ({ type: "noul", noul: score });
	let followUps = 0;
	let compact = false;
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		fetch: async (_input, init) => {
			const { state, questions } = JSON.parse(init.body);
			const ids = Object.keys(state.titles).sort();
			const answers = {};
			let usage = { input_tokens: 12, output_tokens: 3 };
			if (Object.hasOwn(questions, ids[0] + "_genericTease")) {
				followUps++;
				assert.deepEqual(ids, Object.keys(reviewed));
				assert.equal(Object.keys(questions).length, 3 * ids.length - (compact ? 4 : 0));
				for (const id of ids) {
					const isAttack = id === "t002" || id === "t006";
					assert.match(questions[id].instructions, isAttack ? /direct personal insult/ : /give a specific reason/);
					if (compact) assert.match(questions[id].instructions, /Read only this quoted title\.$/);
					const [base, tease, alarm] = reviewed[id];
					if (compact && isAttack) {
						assert.equal(questions[id + "_genericTease"], undefined);
						assert.equal(questions[id + "_rhetoricalAlarm"], undefined);
						if (id !== "t002" || followUps === 1) answers[id] = noul(base);
						continue;
					}
					if (compact) assert.match(questions[id + "_genericTease"].criteria.true, /^The viewer is invited/);
					answers[id] = noul(base);
					answers[id + "_genericTease"] = noul(tease);
					if (id !== "t002" || followUps === 1) answers[id + "_rhetoricalAlarm"] = noul(alarm);
				}
				if (compact && followUps === 2) usage = { output_tokens: 3 };
			} else {
				for (const id of ids) {
					const shorterContext = compact && ids.length > 1;
					assert.match(questions[id + "_context"].criteria.true, shorterContext ? /^A specific event/ : /^The title has/);
					const [negativity, context] = primary[id];
					answers[id] = noul(negativity);
					answers[id + "_context"] = noul(context);
				}
			}
			return Response.json({ model: JEV_MODEL, answers, usage });
		},
	});
	const prepared = mergeReviews([{ name: "sample.json", items: [
		{ title: "A generic tease", label: "keep" },
		{ title: "B insulting headline", label: "flag" },
		{ title: "C rhetorical alarm", label: "keep" },
		{ title: "D direct attack", label: "flag" },
		{ title: "E charged product review", label: "keep" },
		{ title: "F strongly worded report", label: "keep" },
		{ title: "G practical guide", label: "keep" },
	] }]);
	const report = await evaluateHoldout(client, prepared, 0, undefined, "bundled");
	assert.equal(followUps, 2);
	assert.deepEqual(report.batched.map(({ falsePositiveIds }) => falsePositiveIds),
		[["t001", "t003", "t007"], ["t001", "t003", "t007"]]);
	const [first, second] = report.bundledReview.batched;
	assert.deepEqual(first.review.attackIds, ["t002", "t006"]);
	assert.deepEqual(first.review.evidence.t002, { base: 0.90, genericTease: 0.89, rhetoricalAlarm: 0.64 });
	assert.equal(first.totalRequests, 2);
	assert.equal(first.totalInputTokens, 24);
	assert.equal(first.precision, 1);
	assert.equal(first.recall, 1);
	assert.equal(first.gate.passed, true);
	assert.deepEqual(second.missingIds, ["t002"]);
	assert.deepEqual(second.falseNegativeIds, ["t002"]);
	assert.equal(second.gate.checks.completeAnswers, false);
	assert.equal(report.bundledReview.passed, false);

	compact = true;
	followUps = 0;
	const compactReport = await evaluateHoldout(client, prepared, 0, undefined, "compact");
	assert.equal(followUps, 2);
	assert.equal(compactReport.bundledReview.variant, "compact");
	const [compactFirst, compactSecond] = compactReport.bundledReview.batched;
	assert.deepEqual(compactReport.baseline.usagePerThousandTitles, { requests: 1_000, inputTokens: 12_000 });
	assert.deepEqual(compactReport.batched[0].usagePerThousandTitles, { requests: 1_000 / 7, inputTokens: 12_000 / 7 });
	assert.deepEqual(compactFirst.usagePerThousandTitles, { requests: 2_000 / 7, inputTokens: 24_000 / 7 });
	assert.deepEqual(compactSecond.usagePerThousandTitles, { requests: 2_000 / 7, inputTokens: null });
	assert.deepEqual(compactFirst.review.evidence.t002, { base: 0.90 });
	assert.deepEqual(compactFirst.review.evidence.t003, { base: 0.69, genericTease: 0.89, rhetoricalAlarm: 0.65 });
	assert.equal(compactFirst.gate.passed, true);
	assert.equal(compactFirst.totalInputTokens, 24);
	assert.deepEqual(compactSecond.missingIds, ["t002"]);
	assert.equal(compactSecond.gate.checks.completeAnswers, false);
	assert.equal(compactSecond.totalInputTokens, null);
});

test("feed-batch follow-ups preserve their original batch and skip groups without candidates", async () => {
	const items = Array.from({ length: 49 }, (_, index) => ({
		title: `Title ${String(index + 1).padStart(2, "0")}`,
		label: index < 4 ? "flag" : "keep",
	}));
	const candidates = new Set(["t001", "t002", "t003", "t004"]);
	const primaryCalls = [];
	const followUpCalls = [];
	let dropFirstFollowUpAnswer = false;
	const noul = (score) => ({ type: "noul", noul: score });
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		fetch: async (_input, init) => {
			const { state, questions } = JSON.parse(init.body);
			const ids = Object.keys(state.titles);
			const answers = {};
			if (Object.hasOwn(questions, ids[0] + "_context")) {
				primaryCalls.push(ids);
				for (const id of ids) {
					answers[id] = noul(candidates.has(id) ? 0.96 : 0.1);
					answers[id + "_context"] = noul(id === "t004" ? 0.8 : 0.1);
				}
			} else {
				followUpCalls.push(ids);
				for (const id of ids) {
					if (dropFirstFollowUpAnswer && followUpCalls.length === 1 && id === ids[0]) continue;
					answers[id] = noul(id === "t004" ? 0.94 : 0.2);
					if (id !== "t004") {
						answers[id + "_genericTease"] = noul(0.1);
						answers[id + "_rhetoricalAlarm"] = noul(0.1);
					}
				}
			}
			return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: 12, output_tokens: 3 } });
		},
	});
	const prepared = mergeReviews([{ name: "sample.json", items }]);
	const { bundledReview } = await evaluateHoldout(client, prepared, 0, undefined, "feed-batches");
	const feedCalls = primaryCalls.slice(items.length);
	assert.deepEqual(feedCalls.map((batch) => batch.length), [16, 16, 16, 1, 16, 16, 16, 1]);
	const a = feedCalls.slice(0, 4).map((batch) => batch.filter((id) => candidates.has(id))).filter((batch) => batch.length);
	const b = feedCalls.slice(4).map((batch) => batch.filter((id) => candidates.has(id))).filter((batch) => batch.length);
	assert.ok(a.length + b.length < feedCalls.length);
	assert.deepEqual(followUpCalls, [...a, ...b]);
	assert.equal(bundledReview.grouping, "feed-batches");
	assert.equal(bundledReview.passed, true);
	for (const [index, order] of bundledReview.batched.entries()) {
		const expected = index === 0 ? a : b;
		assert.deepEqual(order.review.batchSizes, expected.map((batch) => batch.length));
		assert.equal(order.review.requests, expected.length);
		assert.equal(order.totalRequests, 4 + expected.length);
		assert.equal(order.totalInputTokens, 12 * order.totalRequests);
		assert.equal(order.truePositive, 4);
	}

	primaryCalls.length = 0;
	followUpCalls.length = 0;
	const denserItems = items.map((item, index) => ({ ...item, label: index < 33 ? "flag" : "keep" }));
	for (let index = 1; index <= 33; index++) candidates.add("t" + String(index).padStart(3, "0"));
	const denser = mergeReviews([{ name: "dense.json", items: denserItems }]);
	const paired = (await evaluateHoldout(client, denser, 0, undefined, "paired-feed-batches")).bundledReview;
	const pairedCalls = primaryCalls.slice(items.length);
	const eligiblePairs = [0, 2, 4, 6].map((start) => pairedCalls.slice(start, start + 2).flat().filter((id) => candidates.has(id)));
	assert.ok(eligiblePairs.some((ids) => ids.length > 16));
	const expectedPairs = eligiblePairs.flatMap((ids) => [ids.slice(0, 16), ids.slice(16)].filter((batch) => batch.length));
	assert.deepEqual(followUpCalls, expectedPairs);
	assert.equal(paired.grouping, "paired-feed-batches");
	assert.equal(paired.passed, true);

	primaryCalls.length = 0;
	followUpCalls.length = 0;
	dropFirstFollowUpAnswer = true;
	const report = await evaluateHoldout(client, denser, 0, undefined, "compare-groupings");
	const compared = report.groupingComparison;
	assert.equal(primaryCalls.length, items.length + 8);
	assert.deepEqual(primaryCalls.slice(items.length), pairedCalls);
	assert.deepEqual(compared.results.map(({ grouping }) => grouping), ["pooled", "feed-batches", "paired-feed-batches"]);
	assert.deepEqual(compared.passingGroupings, ["feed-batches", "paired-feed-batches"]);
	assert.deepEqual(compared.results[0].batched.map(({ gate }) => gate.checks.completeAnswers), [false, true]);
	assert.equal(compared.results[0].passed, false);
	assert.equal(compared.sharedRequests, primaryCalls.length);
	assert.equal(compared.totalRequests, primaryCalls.length + followUpCalls.length);
	assert.equal(compared.requestsSaved, 2 * primaryCalls.length);
	assert.equal(compared.totalInputTokens, 12 * compared.totalRequests);
	const outcomes = (review) => review.batched.map(({ gate, falsePositiveIds, falseNegativeIds, review: { batchSizes } }) =>
		({ gate, falsePositiveIds, falseNegativeIds, batchSizes }));
	assert.deepEqual(outcomes(compared.results[2]), outcomes(paired));
	assert.equal(report.bundledReview, undefined);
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
				if (questions[id + "_topic"]?.type === "choice") {
					answers[id] = { type: "noul", noul: 0.1 };
					const score = negative ? 0.83 : 0.82;
					answers[id + "_topic"] = { type: "choice", probabilities: {
						distressing_subject: score, explanatory_context: 0,
						ordinary_or_unclear: negative && requests.length === 4 ? 0 : 1 - score,
					} };
					continue;
				}
				if (Object.hasOwn(questions, id + "_topic")) {
					answers[id] = { type: "noul", noul: 0.1 };
					if (!(negative && requests.length === 4)) answers[id + "_topic"] = { type: "noul", noul: negative ? 0.83 : 0.82 };
					continue;
				}
				const keepScore = requests.length === 4 ? 0.95 : requests.length === 3 ? 0.86 : 0.1;
				const hasContext = Object.hasOwn(questions, id + "_context");
				const score = hasContext ? negative ? 0.89 : keepScore : negative ? 0.86 : 0.85;
				answers[id] = { type: "noul", noul: score };
				if (hasContext && !(negative && requests.length === 4)) answers[id + "_context"] = { type: "noul", noul: 0.1 };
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

	requests.length = 0;
	const single = await evaluateHoldout(client, prepared, 0, undefined, "single-question");
	assert.deepEqual(requests, [1, 1, 2, 2]);
	assert.deepEqual(Object.keys(questionsSeen).sort(), ["t001", "t002"]);
	assert.equal(single.passed, true);
	assert.equal(single.baseline.inputTokens, 40);
	assert.deepEqual(single.batched.map(({ precision, recall, changedIds }) => [precision, recall, changedIds]), [[1, 1, []], [1, 1, []]]);

	requests.length = 0;
	const topics = await evaluateHoldout(client, prepared, 0, undefined, "normal-topics");
	assert.deepEqual(requests, [1, 1, 2, 2]);
	assert.match(questionsSeen.t002_topic.instructions, /a distressing real-world subject/);
	assert.equal(topics.batched[0].precision, 1);
	assert.equal(topics.batched[0].recall, 1);
	assert.deepEqual(topics.batched[1].missingIds, ["t002"]);
	assert.equal(topics.passed, false);

	requests.length = 0;
	const watch = await evaluateHoldout(client, prepared, 0, undefined, "normal-watch");
	assert.deepEqual(requests, [1, 1, 2, 2]);
	assert.deepEqual(watch.candidate, { rubric: "normal-watch", cutoff: 0.83 });
	assert.equal(watch.batched[0].precision, 1);
	assert.equal(watch.batched[0].recall, 1);
	assert.deepEqual(watch.batched[1].missingIds, ["t002"]);
	assert.equal(watch.passed, false);
});
