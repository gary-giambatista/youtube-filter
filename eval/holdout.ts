import { TypeSafeClient } from "@typesafe-ai/sdk";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { isJevContextRubric, JEV_CONFIRMATION_RUBRIC, JEV_CONTEXT_RUBRIC, JEV_CONTEXT_RUBRICS,
	JEV_EXPLICIT_FRAMING_RUBRIC, JEV_KEEP_CONTEXT_RUBRIC, JEV_KEEP_EVIDENCE_RUBRIC, JEV_MODEL,
	JEV_TARGETED_ATTACK_RUBRIC, type JevContextRubricVersion, type JevRubricVersion } from "../src/shared/jev.ts";
import { PILOT_BATCH_SIZE } from "../src/shared/pilot.ts";
import { readHoldout, titleIdentity, type HoldoutItem, type HoldoutLabel } from "../src/shared/holdout.ts";
import { matchesNegativity, NEGATIVITY_MATCH_STRENGTHS } from "../src/shared/negativity.ts";
import { AMBIGUITY_CUTOFFS, compactContextScoring, createBundledReview } from "./bundledReview.ts";
import { checkQualityGate, DEFAULT_CONTEXT_LIMIT, makeHoldoutExamples, measure, MIN_INTERVAL_MS, QUALITY_GATE, readExamples, summarize } from "./jev.ts";

const SEEDS = ["a", "b"];
export const KEEP_CONTEXT_CUTOFF = 0.7;
const TARGETED_ATTACK_CUTOFF = 0.9;
type FlagReview = boolean | "keep-context" | "all-flags" | "context-conflicts" | "bundled" | "compact";
const flagReviews = {
	confirm: { rubric: JEV_CONFIRMATION_RUBRIC, cutoff: 0.9, includeWeak: false, keepFlag: (score: number, cutoff: number) => score >= cutoff },
	"keep-context": { rubric: JEV_KEEP_CONTEXT_RUBRIC, cutoff: KEEP_CONTEXT_CUTOFF, includeWeak: false, keepFlag: (score: number, cutoff: number) => score < cutoff },
	"all-flags": { rubric: JEV_KEEP_EVIDENCE_RUBRIC, cutoff: KEEP_CONTEXT_CUTOFF, includeWeak: true, keepFlag: (score: number, cutoff: number) => score < cutoff },
} as const;

type ReviewExport = { name: string; items: HoldoutItem[] };
type SourceLabel = { file: number; row: number; label: HoldoutLabel };

export function mergeReviews(reviews: readonly ReviewExport[], excludedIdentities: ReadonlySet<string> = new Set()) {
	const grouped = new Map<string, { title: string; labels: SourceLabel[] }>();
	const files = reviews.map(({ name, items }, fileIndex) => {
		const file = fileIndex + 1;
		for (const [rowIndex, { title, label }] of items.entries()) {
			const identity = titleIdentity(title);
			const group = grouped.get(identity) ?? { title, labels: [] };
			if (title < group.title) group.title = title;
			group.labels.push({ file, row: rowIndex + 1, label });
			grouped.set(identity, group);
		}
		return { file, name, submittedLabels: items.length };
	});
	const items: HoldoutItem[] = [];
	const sources: SourceLabel[][] = [];
	const excluded: SourceLabel[][] = [];
	const conflicts: { title: string; labels: SourceLabel[] }[] = [];
	let matchingLabelsCollapsed = 0;
	for (const identity of [...grouped.keys()].sort()) {
		const group = grouped.get(identity)!;
		if (excludedIdentities.has(identity)) {
			excluded.push(group.labels);
			continue;
		}
		const label = group.labels[0].label;
		if (group.labels.some((source) => source.label !== label)) {
			conflicts.push(group);
			continue;
		}
		items.push({ title: group.title, label });
		sources.push(group.labels);
		matchingLabelsCollapsed += group.labels.length - 1;
	}
	const flag = items.filter((item) => item.label === "flag").length;
	const keep = items.length - flag;
	return {
		items,
		sources,
		sample: {
			files,
			keep,
			flag,
			matchingLabelsCollapsed,
			conflicts,
			excluded,
			fingerprint: createHash("sha256").update(JSON.stringify(items)).digest("hex"),
		},
	};
}

export async function readExclusionFile(path: string) {
	const name = basename(path);
	try {
		const input = await readFile(path, "utf8");
		const rows = extname(path).toLowerCase() === ".tsv" ? readExamples(input) : readHoldout(JSON.parse(input));
		return { name, identities: rows.map(({ title }) => titleIdentity(title)) };
	} catch (error) {
		throw new Error(`Could not read exclusion file ${name}. ${error instanceof Error ? error.message : "Invalid dataset."}`);
	}
}

export async function readReviewFile(path: string) {
	const name = basename(path);
	try {
		const items = readHoldout(JSON.parse(await readFile(path, "utf8")));
		return { name, items };
	} catch (error) {
		throw new Error(`Could not read ${name}. ${error instanceof Error ? error.message : "Invalid export."}`);
	}
}

export async function prepareReviews(reviewPaths: readonly string[], exclusionPaths: readonly string[] = []) {
	const [reviews, exclusionFiles] = await Promise.all([
		Promise.all(reviewPaths.map(readReviewFile)),
		Promise.all(exclusionPaths.map(readExclusionFile)),
	]);
	const prepared = mergeReviews(reviews, new Set(exclusionFiles.flatMap(({ identities }) => identities)));
	return { ...prepared, sample: { ...prepared.sample, exclusionFiles: exclusionFiles.map(({ name }) => name) } };
}

export async function evaluateHoldout(
	client: TypeSafeClient,
	prepared: ReturnType<typeof mergeReviews>,
	interval = MIN_INTERVAL_MS,
	rubric: JevContextRubricVersion | typeof JEV_EXPLICIT_FRAMING_RUBRIC = JEV_CONTEXT_RUBRIC,
	flagReview: FlagReview = false,
) {
	if (!prepared.sample.keep || !prepared.sample.flag) throw new Error("The agreed sample needs both Keep and Flag labels.");
	validateReviewRubric(flagReview, rubric);
	const examples = makeHoldoutExamples(prepared.items);
	const baselineMeasurement = await measure(client, examples, 1, SEEDS[0], interval, rubric);
	const compact = flagReview === "compact";
	const measurements: (typeof baselineMeasurement)[] = [];
	for (const seed of SEEDS) {
		if (interval) await delay(interval);
		measurements.push(await measure(client, examples, PILOT_BATCH_SIZE, seed, interval, compact ? compactContextScoring : rubric));
	}

	function summarizeStrength(threshold: number) {
		const baseline = summarize(examples, baselineMeasurement, threshold, undefined, DEFAULT_CONTEXT_LIMIT);
		const batched = measurements.map((measurement) => {
			const scores = summarize(examples, measurement, threshold, baselineMeasurement, DEFAULT_CONTEXT_LIMIT);
			return { ...scores, gate: checkQualityGate(scores, baseline) };
		});
		return {
			cutoffs: { negativity: threshold, ...(baselineMeasurement.contextScores && { context: DEFAULT_CONTEXT_LIMIT }) },
			passed: batched.every(({ gate }) => gate.passed),
			baseline,
			batched,
		};
	}

	const normal = summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.normal);
	const { normal: cutoff, weak } = NEGATIVITY_MATCH_STRENGTHS;
	function conflictsWithContext(measurement: typeof baselineMeasurement, id: string) {
		const score = measurement.scores.get(id);
		const context = measurement.contextScores?.get(id);
		return score !== undefined && score >= weak && context !== undefined && context >= DEFAULT_CONTEXT_LIMIT;
	}

	async function checkCandidates(candidates: typeof examples, seed: string, reviewRubric: JevRubricVersion) {
		if (interval && candidates.length) await delay(interval);
		const checked = await measure(client, candidates, PILOT_BATCH_SIZE, seed, interval, reviewRubric);
		return {
			checked,
			details: {
				checkedIds: candidates.map(({ id }) => id),
				scores: Object.fromEntries(checked.scores),
				requests: checked.requests,
				inputTokens: checked.inputTokens,
				rateLimited: checked.rateLimited,
				failed: checked.failed,
			},
		};
	}

	async function reviewBatches(method: keyof typeof flagReviews, recoverConflicts = false) {
		const review = flagReviews[method];
		const batched = [];
		for (const measurement of measurements) {
			const contextScores = measurement.contextScores && new Map(measurement.contextScores);
			const scores = new Map(measurement.scores);
			const conflicts = recoverConflicts ? examples.filter(({ id }) => conflictsWithContext(measurement, id)) : [];
			const attackReview = recoverConflicts
				? await checkCandidates(conflicts, measurement.seed, JEV_TARGETED_ATTACK_RUBRIC)
				: undefined;
			if (attackReview && contextScores) {
				for (const { id } of conflicts) {
					const evidence = attackReview.checked.scores.get(id);
					if (evidence === undefined) scores.delete(id);
					else if (evidence >= TARGETED_ATTACK_CUTOFF) contextScores.set(id, 0);
				}
			}
			const candidates = examples.filter(({ id }) => {
				const score = measurement.scores.get(id);
				return score !== undefined && (review.includeWeak || score < weak)
					&& (measurement.contextScores ? matchesNegativity(score, measurement.contextScores.get(id), cutoff) : score >= cutoff);
			});
			const { checked, details } = await checkCandidates(candidates, measurement.seed, review.rubric);
			for (const { id } of candidates) {
				const reviewScore = checked.scores.get(id);
				if (reviewScore === undefined) scores.delete(id);
				else if (!review.keepFlag(reviewScore, review.cutoff)) scores.set(id, 0);
			}
			const summary = summarize(examples, {
				...measurement, scores, contextScores,
				unexpectedIds: measurement.unexpectedIds + checked.unexpectedIds + (attackReview?.checked.unexpectedIds ?? 0),
			}, cutoff, baselineMeasurement);
			batched.push({
				...summary,
				gate: checkQualityGate(summary, normal.baseline),
				...(method === "confirm" ? { confirmation: details } : { contextReview: details }),
				...(attackReview && {
					attackReview: attackReview.details,
					totalRequests: measurement.requests + checked.requests + attackReview.checked.requests,
				}),
			});
		}
		return {
			rubric: review.rubric,
			cutoff: review.cutoff,
			...(recoverConflicts && { attackRubric: JEV_TARGETED_ATTACK_RUBRIC, attackCutoff: TARGETED_ATTACK_CUTOFF }),
			passed: batched.every(({ gate }) => gate.passed),
			batched,
		};
	}

	async function reviewBundledBatches() {
		const cutoffs = { attack: TARGETED_ATTACK_CUTOFF, keep: KEEP_CONTEXT_CUTOFF };
		const batched = [];
		for (const measurement of measurements) {
			const contextScores = new Map(measurement.contextScores);
			const scores = new Map(measurement.scores);
			const attackIds = new Set(examples.filter(({ id }) => conflictsWithContext(measurement, id)).map(({ id }) => id));
			const candidates = examples.filter(({ id }) => attackIds.has(id) || matchesNegativity(scores.get(id), contextScores.get(id), cutoff));
			const scoring = createBundledReview(attackIds, cutoffs, compact);
			if (interval && candidates.length) await delay(interval);
			const checked = await measure(client, candidates, PILOT_BATCH_SIZE, measurement.seed, interval, scoring);
			for (const { id } of candidates) {
				const answer = checked.scores.get(id);
				if (answer === undefined) scores.delete(id);
				else if (answer === 0) scores.set(id, 0);
				else contextScores.set(id, 0);
			}
			const summary = summarize(examples, {
				...measurement, scores, contextScores, unexpectedIds: measurement.unexpectedIds + checked.unexpectedIds,
			}, cutoff, baselineMeasurement);
			batched.push({
				...summary,
				gate: checkQualityGate(summary, normal.baseline),
				totalRequests: measurement.requests + checked.requests,
				totalInputTokens: measurement.requestsWithUsage === measurement.requests && checked.requestsWithUsage === checked.requests
					? measurement.inputTokens + checked.inputTokens
					: null,
				review: {
					checkedIds: candidates.map(({ id }) => id),
					attackIds: [...attackIds],
					evidence: Object.fromEntries(scoring.evidence),
					requests: checked.requests,
					inputTokens: checked.inputTokens,
					rateLimited: checked.rateLimited,
					failed: checked.failed,
				},
			});
		}
		return {
			variant: compact ? "compact" : "standard",
			cutoffs: { ...cutoffs, ...AMBIGUITY_CUTOFFS },
			passed: batched.every(({ gate }) => gate.passed),
			batched,
		};
	}

	return {
		model: JEV_MODEL,
		rubric,
		criteria: QUALITY_GATE,
		...normal,
		...(flagReview === true && { borderlineConfirmation: await reviewBatches("confirm") }),
		...(flagReview === "keep-context" && { borderlineContextReview: await reviewBatches("keep-context") }),
		...(flagReview === "all-flags" && { allFlagContextReview: await reviewBatches("all-flags") }),
		...(flagReview === "context-conflicts" && { contextConflictReview: await reviewBatches("all-flags", true) }),
		...((flagReview === "bundled" || compact) && { bundledReview: await reviewBundledBatches() }),
		strengthComparisons: {
			weak: summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.weak),
			strong: summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.strong),
		},
		caseSources: Object.fromEntries(examples.map(({ id }, index) => [id, prepared.sources[index]])),
	};
}

function validateReviewRubric(flagReview: FlagReview, rubric: string) {
	if ((flagReview === "context-conflicts" || flagReview === "bundled") && !isJevContextRubric(rubric)) {
		throw new Error("This flag review requires a rubric with a separate context score.");
	}
	if (flagReview === "compact" && rubric !== JEV_CONTEXT_RUBRIC) {
		throw new Error(`The compact review uses ${JEV_CONTEXT_RUBRIC} as the single-title baseline.`);
	}
}

async function main() {
	const { values, positionals } = parseArgs({
		options: {
			prepare: { type: "boolean" },
			exclude: { type: "string", multiple: true },
			rubric: { type: "string", default: JEV_CONTEXT_RUBRIC },
			"confirm-borderline": { type: "boolean" },
			"review-borderline-context": { type: "boolean" },
			"review-all-flags": { type: "boolean" },
			"review-context-conflicts": { type: "boolean" },
			"review-bundled": { type: "boolean" },
			"review-compact": { type: "boolean" },
		},
		allowPositionals: true,
	});
	if (!positionals.length) {
		throw new Error("Usage: npm run eval:holdout -- [--prepare] [--rubric <rubric>] [--confirm-borderline | --review-borderline-context | --review-all-flags | --review-context-conflicts | --review-bundled | --review-compact] [--exclude <corpus.tsv|review.json>] <review.json> [more-reviews.json ...]");
	}
	if (!isJevContextRubric(values.rubric) && values.rubric !== JEV_EXPLICIT_FRAMING_RUBRIC) {
		throw new Error(`Use one of ${[...JEV_CONTEXT_RUBRICS, JEV_EXPLICIT_FRAMING_RUBRIC].join(", ")} for --rubric.`);
	}
	const { rubric } = values;
	const confirmBorderline = values["confirm-borderline"];
	const reviewBorderlineContext = values["review-borderline-context"];
	const reviewAllFlags = values["review-all-flags"];
	const reviewContextConflicts = values["review-context-conflicts"];
	const reviewBundled = values["review-bundled"];
	const reviewCompact = values["review-compact"];
	if ([confirmBorderline, reviewBorderlineContext, reviewAllFlags, reviewContextConflicts, reviewBundled, reviewCompact].filter(Boolean).length > 1) {
		throw new Error("Choose one flag review option at a time.");
	}
	const flagReview = reviewCompact ? "compact" : reviewBundled ? "bundled" : reviewContextConflicts ? "context-conflicts"
		: reviewAllFlags ? "all-flags" : reviewBorderlineContext ? "keep-context" : (confirmBorderline ?? false);
	validateReviewRubric(flagReview, rubric);
	const prepared = await prepareReviews(positionals, values.exclude);
	const { items, sample } = prepared;
	const canBenchmark = sample.keep > 0 && sample.flag > 0;
	if (values.prepare) {
		const batchRequests = canBenchmark ? SEEDS.length * Math.ceil(items.length / PILOT_BATCH_SIZE) : 0;
		console.log(JSON.stringify({
			rubric,
			sample,
			canBenchmark,
			plannedRequests: canBenchmark ? items.length + batchRequests : 0,
			...(confirmBorderline && { maximumConfirmationRequests: batchRequests }),
			...(reviewBorderlineContext && { maximumContextReviewRequests: batchRequests }),
			...(reviewAllFlags && { maximumAllFlagReviewRequests: batchRequests }),
			...(reviewContextConflicts && { maximumContextConflictReviewRequests: canBenchmark ? batchRequests + SEEDS.length : 0 }),
			...(reviewBundled && { maximumBundledReviewRequests: batchRequests }),
			...(reviewCompact && { maximumBundledReviewRequests: batchRequests, reviewVariant: "compact" }),
		}, null, 2));
		return;
	}
	if (!canBenchmark) throw new Error("After removing exclusions and conflicts, the sample needs both Keep and Flag labels.");
	if (!process.env.TYPESAFE_API_KEY) throw new Error("Set TYPESAFE_API_KEY in .env.local to run the live holdout benchmark.");
	const client = new TypeSafeClient({ baseURL: "https://api.typesafe.ai", retry: { maxRetries: 0 }, logLevel: "off" });
	const report = await evaluateHoldout(client, prepared, MIN_INTERVAL_MS, rubric, flagReview);
	console.log(JSON.stringify({ sample, ...report }, null, 2));
	if (!(report.bundledReview?.passed ?? report.contextConflictReview?.passed ?? report.passed)) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "The holdout benchmark failed.");
		process.exitCode = 1;
	});
}
