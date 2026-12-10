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
import { checkQualityGate, DEFAULT_CONTEXT_LIMIT, makeBatches, makeHoldoutExamples, measure, measureBatches, MIN_INTERVAL_MS,
	QUALITY_GATE, readExamples, summarize } from "./jev.ts";
import { isNormalCandidate, normalCandidates } from "./normalScoring.ts";
import { readReviewPacketTitles } from "./packetTitles.ts";

const SEEDS = ["a", "b"];
export const KEEP_CONTEXT_CUTOFF = 0.7;
const TARGETED_ATTACK_CUTOFF = 0.9;
const BUNDLED_CUTOFFS = { attack: TARGETED_ATTACK_CUTOFF, keep: KEEP_CONTEXT_CUTOFF, ...AMBIGUITY_CUTOFFS };
const REVIEW_GROUPINGS = ["pooled", "feed-batches", "paired-feed-batches"] as const;
type ReviewGrouping = typeof REVIEW_GROUPINGS[number];
type FlagReview = boolean | "keep-context" | "all-flags" | "context-conflicts" | "bundled" | "compact" | "compare-groupings" | keyof typeof normalCandidates
	| Exclude<ReviewGrouping, "pooled">;
const flagReviews = {
	confirm: { rubric: JEV_CONFIRMATION_RUBRIC, cutoff: 0.9, includeWeak: false, keepFlag: (score: number, cutoff: number) => score >= cutoff },
	"keep-context": { rubric: JEV_KEEP_CONTEXT_RUBRIC, cutoff: KEEP_CONTEXT_CUTOFF, includeWeak: false, keepFlag: (score: number, cutoff: number) => score < cutoff },
	"all-flags": { rubric: JEV_KEEP_EVIDENCE_RUBRIC, cutoff: KEEP_CONTEXT_CUTOFF, includeWeak: true, keepFlag: (score: number, cutoff: number) => score < cutoff },
} as const;

type ReviewExport = { name: string; items: HoldoutItem[] };
type SourceLabel = { file: number; row: number; label: HoldoutLabel };
type ReviewPacket = { name: string; titles: string[] };

export function mergeReviews(
	reviews: readonly ReviewExport[],
	excludedIdentities: ReadonlySet<string> = new Set(),
	packet?: ReviewPacket,
) {
	const assignment = packet && new Map(packet.titles.map((title) => [titleIdentity(title), title]));
	const outsideAssignment: SourceLabel[] = [];
	const grouped = new Map<string, { title: string; labels: SourceLabel[] }>();
	const files = reviews.map(({ name, items }, fileIndex) => {
		const file = fileIndex + 1;
		for (const [rowIndex, { title, label }] of items.entries()) {
			const identity = titleIdentity(title);
			const source = { file, row: rowIndex + 1, label };
			const assignedTitle = assignment?.get(identity);
			if (assignment && assignedTitle === undefined) {
				outsideAssignment.push(source);
				continue;
			}
			const wording = assignedTitle ?? title;
			const group = grouped.get(identity) ?? { title: wording, labels: [] };
			if (wording < group.title) group.title = wording;
			group.labels.push(source);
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
	const previouslySeen = assignment ? [...assignment.keys()].filter((identity) => excludedIdentities.has(identity)).length : 0;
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
			...(packet && {
				packet: {
					name: packet.name,
					fingerprint: createHash("sha256").update(JSON.stringify(packet.titles)).digest("hex"),
					assigned: packet.titles.length,
					previouslySeen,
					unlabeled: packet.titles.length - previouslySeen - items.length - conflicts.length,
					outsideAssignment,
				},
			}),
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

export async function prepareReviews(reviewPaths: readonly string[], exclusionPaths: readonly string[] = [], packetPath?: string) {
	const [reviews, exclusionFiles, packet] = await Promise.all([
		Promise.all(reviewPaths.map(readReviewFile)),
		Promise.all(exclusionPaths.map(readExclusionFile)),
		packetPath ? readFile(packetPath, "utf8").then((html) => ({ name: basename(packetPath), titles: readReviewPacketTitles(html) })) : undefined,
	]);
	const prepared = mergeReviews(reviews, new Set(exclusionFiles.flatMap(({ identities }) => identities)), packet);
	return { ...prepared, sample: { ...prepared.sample, exclusionFiles: exclusionFiles.map(({ name }) => name) } };
}

export async function evaluateHoldout(
	client: TypeSafeClient,
	prepared: ReturnType<typeof mergeReviews>,
	interval = MIN_INTERVAL_MS,
	rubric: JevContextRubricVersion | typeof JEV_EXPLICIT_FRAMING_RUBRIC = JEV_CONTEXT_RUBRIC,
	flagReview: FlagReview = false,
) {
	if (prepared.sample.packet?.outsideAssignment.length) throw new Error("The label exports contain titles outside the supplied review packet.");
	if (!prepared.sample.keep || !prepared.sample.flag) throw new Error("The agreed sample needs both Keep and Flag labels.");
	validateReviewRubric(flagReview, rubric);
	const examples = makeHoldoutExamples(prepared.items);
	const baselineMeasurement = await measure(client, examples, 1, SEEDS[0], interval, rubric);
	const grouping = flagReview === "feed-batches" || flagReview === "paired-feed-batches" ? flagReview : "pooled";
	const compareGroupings = flagReview === "compare-groupings";
	const candidate = isNormalCandidate(flagReview) ? normalCandidates[flagReview] : undefined;
	const compact = flagReview === "compact" || compareGroupings || grouping !== "pooled";
	const batchScoring = candidate?.scoring ?? (compact ? compactContextScoring : rubric);
	const measurements: (typeof baselineMeasurement)[] = [];
	for (const seed of SEEDS) {
		if (interval) await delay(interval);
		measurements.push(await measure(client, examples, PILOT_BATCH_SIZE, seed, interval, batchScoring));
	}

	function summarizeUsage(initial: typeof baselineMeasurement, followUp?: typeof baselineMeasurement) {
		const totalRequests = initial.requests + (followUp?.requests ?? 0);
		const measuredRequests = initial.requestsWithUsage + (followUp?.requestsWithUsage ?? 0);
		const totalInputTokens = measuredRequests === totalRequests ? initial.inputTokens + (followUp?.inputTokens ?? 0) : null;
		return {
			totalRequests,
			totalInputTokens,
			usagePerThousandTitles: {
				requests: totalRequests * 1_000 / examples.length,
				inputTokens: totalInputTokens === null ? null : totalInputTokens * 1_000 / examples.length,
			},
		};
	}

	function summarizeStrength(threshold: number, batchThreshold = threshold) {
		const baseline = {
			...summarize(examples, baselineMeasurement, threshold, undefined, DEFAULT_CONTEXT_LIMIT),
			usagePerThousandTitles: summarizeUsage(baselineMeasurement).usagePerThousandTitles,
		};
		const batched = measurements.map((measurement) => {
			const scores = summarize(examples, measurement, batchThreshold, baselineMeasurement, DEFAULT_CONTEXT_LIMIT, threshold);
			return {
				...scores,
				gate: checkQualityGate(scores, baseline),
				usagePerThousandTitles: summarizeUsage(measurement).usagePerThousandTitles,
			};
		});
		return {
			cutoffs: { negativity: threshold, ...(baselineMeasurement.contextScores && { context: DEFAULT_CONTEXT_LIMIT }) },
			passed: batched.every(({ gate }) => gate.passed),
			baseline,
			batched,
		};
	}

	const normal = summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.normal, candidate?.cutoff);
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

	async function reviewBundledBatches(grouping: ReviewGrouping) {
		const batched = [];
		for (const measurement of measurements) {
			const contextScores = new Map(measurement.contextScores);
			const scores = new Map(measurement.scores);
			const attackIds = new Set(examples.filter(({ id }) => conflictsWithContext(measurement, id)).map(({ id }) => id));
			const candidates = examples.filter(({ id }) => attackIds.has(id) || matchesNegativity(scores.get(id), contextScores.get(id), cutoff));
			const candidateIds = new Set(candidates.map(({ id }) => id));
			const followUpBatches = grouping === "pooled"
				? makeBatches(candidates, PILOT_BATCH_SIZE, measurement.seed)
				: makeBatches(examples, (grouping === "paired-feed-batches" ? 2 : 1) * PILOT_BATCH_SIZE, measurement.seed)
					.flatMap((batch) => makeBatches(batch.filter(({ id }) => candidateIds.has(id)), PILOT_BATCH_SIZE, measurement.seed));
			const scoring = createBundledReview(attackIds, BUNDLED_CUTOFFS, compact);
			if (interval && candidates.length) await delay(interval);
			const checked = await measureBatches(client, followUpBatches, PILOT_BATCH_SIZE, measurement.seed, interval, scoring);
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
				...summarizeUsage(measurement, checked),
				review: {
					checkedIds: candidates.map(({ id }) => id),
					attackIds: [...attackIds],
					evidence: Object.fromEntries(scoring.evidence),
					batchSizes: followUpBatches.map((batch) => batch.length),
					requests: checked.requests,
					inputTokens: checked.inputTokens,
					requestsWithUsage: checked.requestsWithUsage,
					rateLimited: checked.rateLimited,
					failed: checked.failed,
				},
			});
		}
		return {
			variant: compact ? "compact" : "standard",
			grouping,
			cutoffs: BUNDLED_CUTOFFS,
			passed: batched.every(({ gate }) => gate.passed),
			batched,
		};
	}

	async function compareReviewGroupings() {
		const results = [];
		for (const grouping of REVIEW_GROUPINGS) results.push(await reviewBundledBatches(grouping));
		const shared = [baselineMeasurement, ...measurements];
		const followUps = results.flatMap(({ batched }) => batched.map(({ review }) => review));
		const calls = [...shared, ...followUps];
		const sharedRequests = shared.reduce((total, { requests }) => total + requests, 0);
		return {
			passingGroupings: results.filter(({ passed }) => passed).map(({ grouping }) => grouping),
			sharedRequests,
			requestsSaved: sharedRequests * (results.length - 1),
			totalRequests: calls.reduce((total, { requests }) => total + requests, 0),
			totalInputTokens: calls.every(({ requests, requestsWithUsage }) => requests === requestsWithUsage)
				? calls.reduce((total, { inputTokens }) => total + inputTokens, 0)
				: null,
			results,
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
		...((flagReview === "bundled" || compact) && !compareGroupings && { bundledReview: await reviewBundledBatches(grouping) }),
		...(compareGroupings && { groupingComparison: await compareReviewGroupings() }),
		...(candidate ? { candidate: { rubric: flagReview, cutoff: candidate.cutoff } } : { strengthComparisons: {
			weak: summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.weak),
			strong: summarizeStrength(NEGATIVITY_MATCH_STRENGTHS.strong),
		} }),
		caseSources: Object.fromEntries(examples.map(({ id }, index) => [id, prepared.sources[index]])),
	};
}

function validateReviewRubric(flagReview: FlagReview, rubric: string) {
	if (isNormalCandidate(flagReview) && rubric !== JEV_CONTEXT_RUBRIC) {
		throw new Error(`The ${flagReview} candidate uses ${JEV_CONTEXT_RUBRIC} as its single-title baseline.`);
	}
	if ((flagReview === "context-conflicts" || flagReview === "bundled") && !isJevContextRubric(rubric)) {
		throw new Error("This flag review requires a rubric with a separate context score.");
	}
	if ((flagReview === "compact" || flagReview === "compare-groupings" || flagReview === "feed-batches" || flagReview === "paired-feed-batches")
		&& rubric !== JEV_CONTEXT_RUBRIC) {
		throw new Error(`The compact review uses ${JEV_CONTEXT_RUBRIC} as the single-title baseline.`);
	}
}

async function main() {
	const { values, positionals } = parseArgs({
		options: {
			prepare: { type: "boolean" },
			exclude: { type: "string", multiple: true },
			packet: { type: "string" },
			rubric: { type: "string", default: JEV_CONTEXT_RUBRIC },
			"confirm-borderline": { type: "boolean" },
			"review-borderline-context": { type: "boolean" },
			"review-all-flags": { type: "boolean" },
			"review-context-conflicts": { type: "boolean" },
			"review-bundled": { type: "boolean" },
			"review-compact": { type: "boolean" },
			"review-feed-batches": { type: "boolean" },
			"pool-adjacent": { type: "boolean" },
			"compare-review-groupings": { type: "boolean" },
			"single-question-candidate": { type: "boolean" },
			"normal-topics-candidate": { type: "boolean" },
			"normal-candidate": { type: "string" },
		},
		allowPositionals: true,
	});
	if (!positionals.length && !(values.prepare && values.packet)) {
		throw new Error("Usage: npm run eval:holdout -- [--prepare] [--packet <review.html>] [--rubric <rubric>] [--confirm-borderline | --review-borderline-context | --review-all-flags | --review-context-conflicts | --review-bundled | --review-compact | --review-feed-batches [--pool-adjacent] | --compare-review-groupings | --normal-candidate <name>] [--exclude <corpus.tsv|review.json>] <review.json> [more-reviews.json ...]. Omit labels with --prepare --packet to audit the assignment.");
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
	const reviewFeedBatches = values["review-feed-batches"];
	const compareGroupings = values["compare-review-groupings"];
	const singleQuestion = values["single-question-candidate"];
	const normalTopics = values["normal-topics-candidate"];
	const namedCandidate = values["normal-candidate"];
	if (namedCandidate !== undefined && !isNormalCandidate(namedCandidate)) {
		throw new Error(`Use one of ${Object.keys(normalCandidates).join(", ")} for --normal-candidate.`);
	}
	const candidate = namedCandidate ?? (normalTopics ? "normal-topics" : singleQuestion ? "single-question" : undefined);
	const reviewCompact = values["review-compact"] || reviewFeedBatches || compareGroupings;
	if (values["pool-adjacent"] && !reviewFeedBatches) throw new Error("--pool-adjacent requires --review-feed-batches.");
	if ([confirmBorderline, reviewBorderlineContext, reviewAllFlags, reviewContextConflicts, reviewBundled,
		values["review-compact"], reviewFeedBatches, compareGroupings, singleQuestion, normalTopics, namedCandidate].filter(Boolean).length > 1) {
		throw new Error("Choose one flag review option at a time.");
	}
	const grouping = values["pool-adjacent"] ? "paired-feed-batches" : reviewFeedBatches ? "feed-batches" : "pooled";
	const flagReview = candidate ?? (compareGroupings ? "compare-groupings" : grouping !== "pooled" ? grouping : reviewCompact ? "compact"
		: reviewBundled ? "bundled" : reviewContextConflicts ? "context-conflicts" : reviewAllFlags ? "all-flags"
		: reviewBorderlineContext ? "keep-context" : (confirmBorderline ?? false));
	validateReviewRubric(flagReview, rubric);
	const prepared = await prepareReviews(positionals, values.exclude, values.packet);
	const { items, sample } = prepared;
	const outsideAssignment = sample.packet?.outsideAssignment.length ?? 0;
	const canBenchmark = !outsideAssignment && sample.keep > 0 && sample.flag > 0;
	if (values.prepare) {
		const batchRequests = canBenchmark ? SEEDS.length * Math.ceil(items.length / PILOT_BATCH_SIZE) : 0;
		const eligible = sample.packet ? sample.packet.assigned - sample.packet.previouslySeen : 0;
		const groupingCount = compareGroupings ? REVIEW_GROUPINGS.length : 1;
		console.log(JSON.stringify({
			rubric,
			sample,
			canBenchmark,
			plannedRequests: canBenchmark ? items.length + batchRequests : 0,
			...(candidate && {
				candidate: { rubric: candidate, cutoff: normalCandidates[candidate].cutoff },
				model: JEV_MODEL,
				batchSize: PILOT_BATCH_SIZE,
				seeds: SEEDS,
				cutoffs: { negativity: NEGATIVITY_MATCH_STRENGTHS.normal, context: DEFAULT_CONTEXT_LIMIT },
				criteria: QUALITY_GATE,
				...(sample.packet && {
					maximumRequestsForFullPacket: eligible >= 2 ? eligible + SEEDS.length * Math.ceil(eligible / PILOT_BATCH_SIZE) : 0,
				}),
			}),
			...(confirmBorderline && { maximumConfirmationRequests: batchRequests }),
			...(reviewBorderlineContext && { maximumContextReviewRequests: batchRequests }),
			...(reviewAllFlags && { maximumAllFlagReviewRequests: batchRequests }),
			...(reviewContextConflicts && { maximumContextConflictReviewRequests: canBenchmark ? batchRequests + SEEDS.length : 0 }),
			...(reviewBundled && { maximumBundledReviewRequests: batchRequests }),
			...(reviewCompact && {
				reviewVariant: "compact",
				...(compareGroupings ? { reviewGroupings: REVIEW_GROUPINGS } : { reviewGrouping: grouping }),
				model: JEV_MODEL,
				batchSize: PILOT_BATCH_SIZE,
				seeds: SEEDS,
				cutoffs: { negativity: NEGATIVITY_MATCH_STRENGTHS.normal, context: DEFAULT_CONTEXT_LIMIT, ...BUNDLED_CUTOFFS },
				criteria: QUALITY_GATE,
				maximumBundledReviewRequests: batchRequests * groupingCount,
				...(sample.packet && {
					maximumRequestsForFullPacket: eligible >= 2
						? eligible + (1 + groupingCount) * SEEDS.length * Math.ceil(eligible / PILOT_BATCH_SIZE)
						: 0,
				}),
			}),
		}, null, 2));
		return;
	}
	if (outsideAssignment) throw new Error("The label exports contain titles outside the supplied review packet.");
	if (!canBenchmark) throw new Error("After removing exclusions and conflicts, the sample needs both Keep and Flag labels.");
	if (!process.env.TYPESAFE_API_KEY) throw new Error("Set TYPESAFE_API_KEY in .env.local to run the live holdout benchmark.");
	const client = new TypeSafeClient({ baseURL: "https://api.typesafe.ai", retry: { maxRetries: 0 }, logLevel: "off" });
	const report = await evaluateHoldout(client, prepared, MIN_INTERVAL_MS, rubric, flagReview);
	console.log(JSON.stringify({ sample, ...report }, null, 2));
	const comparisonPassed = report.groupingComparison && report.groupingComparison.passingGroupings.length > 0;
	if (!(comparisonPassed ?? report.bundledReview?.passed ?? report.contextConflictReview?.passed ?? report.passed)) process.exitCode = 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "The holdout benchmark failed.");
		process.exitCode = 1;
	});
}
