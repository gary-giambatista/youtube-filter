import { readJevProbability } from "../src/shared/jev.ts";
import { PUBLIC_NEGATIVITY_MATCH_STRENGTHS } from "../src/shared/negativity.ts";
import { buildNormalFramingRequest, normalWatchScoring } from "../src/shared/normalWatch.ts";

const singleQuestionScoring = {
	buildRequest: buildNormalFramingRequest,
	readScore: (id: string, answers: Record<string, unknown>) => readJevProbability(answers[id]),
};

const normalTopicsScoring = {
	buildRequest(items: { id: string; title: string }[]) {
		const request = singleQuestionScoring.buildRequest(items);
		for (const { id } of items) {
			request.questions[id + "_topic"] = {
				type: "noul",
				instructions: `Read only the quoted title at key ${id}. Does it center on a distressing real-world subject?`,
				criteria: {
					true: "A central subject is severe real-world suffering, violent death, atrocities, war, a major disaster, or a serious economic crash or widespread deprivation, including when discussed factually or historically.",
					false: "The premise is ordinary news, a routine setback, forecasting, preparation, analysis, a review, satire, or fictional events. An incidental mention of harm, negative topic word, or unclear warning is insufficient.",
				},
			};
		}
		return request;
	},
	readScore(id: string, answers: Record<string, unknown>) {
		const framing = readJevProbability(answers[id]);
		const topic = readJevProbability(answers[id + "_topic"]);
		if (framing !== undefined && topic !== undefined) return Math.max(framing, topic);
	},
};

export const normalCandidates = {
	"single-question": { cutoff: 0.86, scoring: singleQuestionScoring },
	"normal-topics": { cutoff: 0.83, scoring: normalTopicsScoring },
	"normal-watch": { cutoff: PUBLIC_NEGATIVITY_MATCH_STRENGTHS.normal, scoring: normalWatchScoring },
};

export function isNormalCandidate(value: unknown): value is keyof typeof normalCandidates {
	return typeof value === "string" && Object.hasOwn(normalCandidates, value);
}
