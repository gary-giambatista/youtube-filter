import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { TypeSafeClient } from "@typesafe-ai/sdk";
import { MODEL, measure, readExamples, summarize } from "../eval/jev.ts";
import { buildJevRequest, JEV_EXPLICIT_FRAMING_RUBRIC, readJevProbability } from "../src/shared/jev.ts";

test("the Jev SDK maps unordered answers and reports missing and unexpected IDs", async () => {
	const examples = readExamples("calibration\tflag\tFlagged title\ncalibration\tkeep\tNeutral title");
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		retry: { maxRetries: 0 },
		fetch: async (input, init) => {
			const request = new Request(input, init);
			assert.equal(new URL(request.url).pathname, "/v1/systemone");
			const payload = await request.json();
			assert.equal(payload.model, MODEL);
			assert.deepEqual(payload.state.titles, { t001: "Flagged title", t002: "Neutral title" });
			assert.match(payload.questions.t001.instructions, /t001/);
			return Response.json({
				model: MODEL,
				answers: { t003: { type: "noul", noul: 0.99 }, t001: { type: "noul", noul: 0.95 } },
				usage: { input_tokens: 37, output_tokens: 10 },
			});
		},
	});
	const report = summarize(examples, await measure(client, examples, 8, "a", 0), 0.8);
	assert.deepEqual(report.missingIds, ["t002"]);
	assert.equal(report.unexpectedIds, 1);
	assert.equal(report.inputTokens, 37);
	assert.equal(report.recall, 1);
	assert.equal(report.precision, 1);
	assert.equal(report.accuracy, 1);
	assert.equal(report.truePositive, 1);
	assert.equal(report.trueNegative, 1);
});

test("the framing rubric sums mutually exclusive flag categories and rejects incomplete responses", () => {
	const probabilities = {
		ordinary_reporting_or_review: 0.25,
		benign_or_unclear: 0.125,
		personal_ridicule: 0.25,
		fear_bait: 0.125,
		contempt_bait: 0.25,
	};
	const answer = { type: "choice", probabilities };
	assert.equal(readJevProbability(answer, "negativity-choice-v1"), 0.625);
	assert.equal(readJevProbability(answer), undefined);
	assert.equal(readJevProbability({ ...answer, probabilities: { ...probabilities, fear_bait: 0.5 } }, "negativity-choice-v1"), undefined);
});

test("explicit framing asks one choice per title and flags only direct attacks or asserted alarm", () => {
	const request = buildJevRequest([{ id: "t1", title: "An uncertain forecast" }], JEV_EXPLICIT_FRAMING_RUBRIC);
	assert.deepEqual(Object.keys(request.questions), ["t1"]);
	assert.equal(request.questions.t1.type, "choice");
	const probabilities = { direct_personal_attack: 0.125, asserted_alarm: 0.25, ordinary_content: 0.125, insufficient_evidence: 0.5 };
	assert.deepEqual(Object.keys(request.questions.t1.criteria), Object.keys(probabilities));
	assert.equal(readJevProbability({ type: "choice", probabilities }, JEV_EXPLICIT_FRAMING_RUBRIC), 0.375);
	assert.equal(readJevProbability({ type: "choice", probabilities: { ...probabilities, insufficient_evidence: 0.25 } }, JEV_EXPLICIT_FRAMING_RUBRIC), undefined);
	assert.equal(readJevProbability({ type: "choice", probabilities: { direct_personal_attack: 0.875, asserted_alarm: 0.125 } }, JEV_EXPLICIT_FRAMING_RUBRIC), undefined);
});

test("the new context experiment changes only the context question", () => {
	const items = [{ id: "t1", title: "An uncertain forecast" }, { id: "t2", title: "A direct attack" }];
	const baseline = buildJevRequest(items, "negativity-context-v1");
	const candidate = buildJevRequest(items, "negativity-context-v3");
	assert.equal(candidate.model, baseline.model);
	assert.deepEqual(candidate.state, baseline.state);
	assert.deepEqual(Object.keys(candidate.questions), Object.keys(baseline.questions));
	for (const { id } of items) {
		assert.deepEqual(candidate.questions[id], baseline.questions[id]);
		assert.notDeepEqual(candidate.questions[id + "_context"], baseline.questions[id + "_context"]);
		assert.match(candidate.questions[id + "_context"].instructions, /key t[12]/);
	}
});

test("context scores can keep reviews visible and missing context cannot flag a title", async () => {
	const examples = readExamples([
		"calibration\tkeep\tA review of the worst camera I own",
		"calibration\tflag\tHostile title with incomplete response",
		"calibration\tflag\tExplicitly hostile title",
	].join("\n"));
	const client = new TypeSafeClient({
		apiKey: "test-api-key",
		baseURL: "https://api.typesafe.ai",
		compression: false,
		logLevel: "off",
		retry: { maxRetries: 0 },
		fetch: async (_input, init) => {
			const { questions } = JSON.parse(init.body);
			assert.equal(Object.keys(questions).length, 6);
			assert.match(questions.t001_context.instructions, /key t001/);
			return Response.json({
				model: MODEL,
				answers: {
					t001: { type: "noul", noul: 0.96 }, t001_context: { type: "noul", noul: 0.81 },
					t002: { type: "noul", noul: 0.99 },
					t003: { type: "noul", noul: 0.95 }, t003_context: { type: "noul", noul: 0.1 },
				},
				usage: { input_tokens: 70, output_tokens: 8 },
			});
		},
	});
	const report = summarize(examples, await measure(client, examples, 16, "a", 0, "negativity-context-v1"), 0.8);
	assert.equal(report.truePositive, 1);
	assert.equal(report.trueNegative, 1);
	assert.deepEqual(report.missingIds, ["t002"]);
	assert.deepEqual(report.falseNegativeIds, ["t002"]);
	assert.equal(report.unexpectedIds, 0);
});

test("the benchmark corpus has disjoint calibration and holdout splits", async () => {
	const examples = readExamples(await readFile(new URL("../eval/titles.tsv", import.meta.url), "utf8"));
	assert.equal(examples.length, 152);
	for (const split of ["calibration", "holdout"]) {
		const group = examples.filter((example) => example.split === split);
		assert.equal(group.length, 76);
		assert.equal(group.filter((example) => example.negative).length, 38);
	}
});
