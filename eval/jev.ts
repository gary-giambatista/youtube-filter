import { APIError, TypeSafeClient, type SystemOneRequest } from "@typesafe-ai/sdk";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { buildJevRequest, isJevContextRubric, JEV_CONTEXT_SUFFIX, JEV_MODEL as MODEL, JEV_RUBRICS, readJevProbability, type JevRubricVersion } from "../src/shared/jev.ts";
import { readHoldout, type HoldoutItem } from "../src/shared/holdout.ts";
import { matchesNegativity, NEGATIVITY_CONTEXT_LIMIT } from "../src/shared/negativity.ts";

export { MODEL };
const SIZES = [1, 4, 8, 16];
export const MIN_INTERVAL_MS = 300;
export const DEFAULT_CONTEXT_LIMIT = NEGATIVITY_CONTEXT_LIMIT;

type Example = { id: string; split: "calibration" | "holdout"; negative: boolean; title: string };

export function readExamples(input: string): Example[] {
	const examples = input.trim().split(/\r?\n/).map((line, index): Example => {
		const [split, label, title, ...extra] = line.split("\t");
		if ((split !== "calibration" && split !== "holdout") || (label !== "flag" && label !== "keep") || !title?.trim() || extra.length) {
			throw new Error(`Invalid example at line ${index + 1}`);
		}
		return { id: `t${String(index + 1).padStart(3, "0")}`, split, negative: label === "flag", title };
	});
	const splitsByTitle = new Map<string, Example["split"]>();
	for (const example of examples) {
		const previous = splitsByTitle.get(example.title);
		if (previous && previous !== example.split) throw new Error(`Example ${example.id} is present in both splits`);
		splitsByTitle.set(example.title, example.split);
	}
	return examples;
}

export function readHoldoutExamples(input: string): Example[] {
	return makeHoldoutExamples(readHoldout(JSON.parse(input)));
}

export function makeHoldoutExamples(items: readonly HoldoutItem[]): Example[] {
	return items.map(({ title, label }, index) => ({
		id: `t${String(index + 1).padStart(3, "0")}`,
		split: "holdout",
		negative: label === "flag",
		title,
	}));
}

type BatchScoring = {
	buildRequest: (items: Example[]) => SystemOneRequest;
	readScore: (id: string, answers: Record<string, unknown>) => number | undefined;
	hasContext?: true;
};

export function makeBatches(examples: Example[], batchSize: number, seed: string) {
	const ordered = examples
		.map((example) => ({ example, order: createHash("sha256").update(`${seed}/${example.id}`).digest("hex") }))
		.sort((a, b) => a.order.localeCompare(b.order))
		.map(({ example }) => example);
	const batches: Example[][] = [];
	for (let index = 0; index < ordered.length; index += batchSize) {
		batches.push(ordered.slice(index, index + batchSize));
	}
	return batches;
}

export async function measure(client: TypeSafeClient, examples: Example[], batchSize: number, seed: string, interval = MIN_INTERVAL_MS, scoring?: JevRubricVersion | BatchScoring) {
	return measureBatches(client, makeBatches(examples, batchSize, seed), batchSize, seed, interval, scoring);
}

export async function measureBatches(client: TypeSafeClient, batches: Example[][], batchSize: number, seed: string, interval: number, scoring?: JevRubricVersion | BatchScoring) {
	const rubric = typeof scoring === "string" ? scoring : undefined;
	const customScoring = typeof scoring === "object" ? scoring : undefined;
	const scores = new Map<string, number>();
	const contextScores = isJevContextRubric(rubric) || customScoring?.hasContext ? new Map<string, number>() : undefined;
	const latency: number[] = [];
	let inputTokens = 0;
	let requestsWithUsage = 0;
	let titlesWithUsage = 0;
	let rateLimited = 0;
	let failed = 0;
	let unexpectedIds = 0;
	let waitMs = 0;
	for (const batch of batches) {
		if (waitMs) await delay(waitMs);
		waitMs = interval;
		const started = performance.now();
		try {
			const request = customScoring ? customScoring.buildRequest(batch) : buildJevRequest(batch, rubric);
			const response = await client.systemOne(request);
			if (response.model !== MODEL) throw new Error(`Unexpected model ID returned for pinned benchmark`);
			latency.push(performance.now() - started);
			if (typeof response.usage.input_tokens === "number") {
				inputTokens += response.usage.input_tokens;
				requestsWithUsage++;
				titlesWithUsage += batch.length;
			}
			for (const id of Object.keys(response.answers)) {
				if (!Object.hasOwn(request.questions, id)) unexpectedIds++;
			}
			for (const { id } of batch) {
				const probability = customScoring ? customScoring.readScore(id, response.answers)
					: readJevProbability(response.answers[id], rubric);
				if (probability === undefined) continue;
				if (contextScores) {
					const context = readJevProbability(response.answers[id + JEV_CONTEXT_SUFFIX]);
					if (context === undefined) continue;
					contextScores.set(id, context);
				}
				scores.set(id, probability);
			}
		} catch (error) {
			if (!(error instanceof APIError)) throw error;
			if (error.status === 429) {
				rateLimited++;
				const retryAfter = error.headers.get("retry-after");
				const retryMs = retryAfter && /^\d+(\.\d+)?$/.test(retryAfter)
					? Number(retryAfter) * 1000 : retryAfter ? Date.parse(retryAfter) - Date.now() : 0;
				waitMs = Math.max(2_000, retryMs || 0);
				if (waitMs > 30_000) throw new Error("TypeSafe requested a cooldown over 30 seconds. Run the benchmark again after the cooldown.");
			} else if (error.status >= 500) {
				failed++;
			} else {
				throw new Error(`TypeSafe rejected the benchmark request (HTTP ${error.status}).`);
			}
		}
	}
	latency.sort((a, b) => a - b);
	const p95 = latency[Math.ceil(latency.length * 0.95) - 1];
	return {
		scores,
		contextScores,
		batchSize,
		seed,
		requests: batches.length,
		p95Ms: p95 === undefined ? null : Math.round(p95),
		inputTokens,
		requestsWithUsage,
		inputTokensPerTitle: titlesWithUsage ? inputTokens / titlesWithUsage : null,
		rateLimited,
		failed,
		unexpectedIds,
	};
}

type Measurement = Awaited<ReturnType<typeof measure>>;

export function summarize(examples: Example[], measurement: Measurement, threshold: number, baseline?: Measurement, contextLimit = DEFAULT_CONTEXT_LIMIT, baselineThreshold = threshold) {
	const { scores, contextScores, ...stats } = measurement;
	const falsePositiveIds: string[] = [];
	const falseNegativeIds: string[] = [];
	const changedIds: string[] = [];
	const missingIds: string[] = [];
	let truePositive = 0;
	let positive = 0;
	for (const { id, negative } of examples) {
		if (negative) positive++;
		const score = scores.get(id);
		const context = contextScores?.get(id);
		if (score === undefined || (contextScores && context === undefined)) missingIds.push(id);
		const flagged = contextScores ? matchesNegativity(score, context, threshold, contextLimit)
			: score !== undefined && score >= threshold;
		const before = baseline?.scores.get(id);
		const previousContext = baseline?.contextScores?.get(id);
		const baselineFlagged = baseline?.contextScores ? matchesNegativity(before, previousContext, baselineThreshold, contextLimit)
			: before !== undefined && before >= baselineThreshold;
		if (score !== undefined && before !== undefined && flagged !== baselineFlagged) changedIds.push(id);
		if (flagged && negative) truePositive++;
		if (flagged && !negative) falsePositiveIds.push(id);
		if (!flagged && negative) falseNegativeIds.push(id);
	}
	const precision = truePositive / (truePositive + falsePositiveIds.length);
	const recall = truePositive / positive;
	const falsePositiveRate = falsePositiveIds.length / (examples.length - positive);
	const trueNegative = examples.length - positive - falsePositiveIds.length;
	const accuracy = (truePositive + trueNegative) / examples.length;
	return { ...stats, ...(contextScores && { contextLimit }), accuracy, truePositive, trueNegative, precision, recall, falsePositiveRate, missingIds, falsePositiveIds, falseNegativeIds, changedIds };
}

export const QUALITY_GATE = { minimumPrecision: 0.9, maximumFalsePositiveIncrease: 0.02, maximumRecallDecrease: 0.02 } as const;

export function checkQualityGate(result: ReturnType<typeof summarize>, reference: ReturnType<typeof summarize>) {
	const checks = {
		completeAnswers: result.missingIds.length === 0 && result.unexpectedIds === 0
			&& reference.missingIds.length === 0 && reference.unexpectedIds === 0,
		precision: result.precision >= QUALITY_GATE.minimumPrecision,
		falsePositiveRate: result.falsePositiveRate <= reference.falsePositiveRate + QUALITY_GATE.maximumFalsePositiveIncrease,
		recall: result.recall >= reference.recall - QUALITY_GATE.maximumRecallDecrease,
	};
	return { passed: Object.values(checks).every(Boolean), checks };
}

function compare(examples: Example[], measurements: Measurement[], threshold: number) {
	const [baseline] = measurements;
	const reference = summarize(examples, baseline, threshold);
	const runs = measurements.map((measurement) => {
		const result = summarize(examples, measurement, threshold, baseline);
		return { ...result, passesQualityGate: checkQualityGate(result, reference).passed };
	});
	const passingSizes = SIZES.filter((size) => runs.filter((run) => run.batchSize === size).every((run) => run.passesQualityGate));
	return { passingSizes, runs };
}

async function main() {
	const [split = "calibration", thresholdArgument = "0.8", dataPath, rubricArgument = "negativity-v1"] = process.argv.slice(2);
	const threshold = Number(thresholdArgument);
	const rubric = JEV_RUBRICS.find((version) => version === rubricArgument);
	if ((split !== "calibration" && split !== "holdout") || !Number.isFinite(threshold) || threshold <= 0 || threshold >= 1 || !rubric) {
		throw new Error(`Usage: npm run eval:jev -- [calibration|holdout] [threshold between 0 and 1] [titles.tsv|holdout.json] [${JEV_RUBRICS.join("|")}]`);
	}
	if (!process.env.TYPESAFE_API_KEY) throw new Error("Set TYPESAFE_API_KEY in your local environment to run the live benchmark.");
	const input = await readFile(dataPath ?? new URL("titles.tsv", import.meta.url), "utf8");
	const isHoldoutExport = dataPath?.toLowerCase().endsWith(".json");
	if (isHoldoutExport && split !== "holdout") throw new Error("Use the holdout split for a YouFilter review export.");
	const examples = (isHoldoutExport ? readHoldoutExamples(input) : readExamples(input)).filter((example) => example.split === split);
	if (!examples.some((example) => example.negative) || !examples.some((example) => !example.negative)) {
		throw new Error("Both flagged and kept examples are needed in the selected split.");
	}
	const client = new TypeSafeClient({ baseURL: "https://api.typesafe.ai", retry: { maxRetries: 0 }, logLevel: "off" });
	const measurements = [await measure(client, examples, 1, "a", MIN_INTERVAL_MS, rubric)];
	for (const size of SIZES.slice(1)) {
		for (const seed of ["a", "b"]) {
			await delay(MIN_INTERVAL_MS);
			measurements.push(await measure(client, examples, size, seed, MIN_INTERVAL_MS, rubric));
		}
	}
	// Only use calibration results to choose a threshold. Rescoring uses the original probabilities.
	const calibration = split === "calibration" ? [0.7, 0.75, 0.8, 0.85, 0.9, 0.95].map((candidate) => {
		const { passingSizes, runs } = compare(examples, measurements, candidate);
		return { threshold: candidate, passingSizes, runs: runs.map(({ batchSize, seed, precision, recall, falsePositiveRate }) => (
			{ batchSize, seed, precision, recall, falsePositiveRate }
		)) };
	}) : undefined;
	const comparison = compare(examples, measurements, threshold);
	const corpus = dataPath ? basename(dataPath) : "titles.tsv";
	console.log(JSON.stringify({ model: MODEL, rubric, corpus, split, titles: examples.length, threshold, ...comparison, calibration }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "The Jev benchmark failed.");
		process.exitCode = 1;
	});
}
