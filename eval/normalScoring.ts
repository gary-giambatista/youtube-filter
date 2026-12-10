import { JEV_MODEL, readJevProbability } from "../src/shared/jev.ts";

const singleQuestionScoring = {
	buildRequest(items: { id: string; title: string }[]) {
		return {
			model: JEV_MODEL,
			state: { titles: Object.fromEntries(items.map(({ id, title }) => [id, title])) },
			questions: Object.fromEntries(items.map(({ id }) => [id, {
				type: "noul" as const,
				instructions: `Read only the quoted title at key ${id}. Would Normal filtering flag its wording?`,
				criteria: {
					true: "The main hook is a direct insult or invitation to pile onto a real target, or to make readers fear a severe consequence asserted or strongly implied (such as broad ruin, dispossession, or societal collapse). A question can imply doom. A named source or an explanation suffix does not neutralize a sweeping claim.",
					false: "Keep bounded news or disagreement, reviews, games, sports, practical advice, broad historical superlatives, or unclear cases. A title reporting a humiliation, quoting an accusation, or teasing an unspecified warning is insufficient without direct abuse, an invitation to mock, or a substantive catastrophic implication.",
				},
			}])),
		};
	},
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

const watchCriteria = {
	distressing_subject: "The main draw is grave harm or its perpetrators, such as fatal disaster, war, serial murder, a major economic crash or mass deprivation. A factual account or bare title explicitly naming the harm can qualify.",
	explanatory_context: "The main draw is understanding an event, practical guidance or a clear lesson. A calm economic explainer can qualify even about a major crisis.",
	ordinary_or_unclear: "Routine news, politics without stated harm, ordinary setbacks, fiction, games, incidental risk, or insufficient evidence.",
};

const normalWatchScoring = {
	buildRequest(items: { id: string; title: string }[]) {
		const request = singleQuestionScoring.buildRequest(items);
		const topics = Object.fromEntries(items.map(({ id }) => [id + "_topic", {
			type: "choice" as const,
			instructions: `Read only the quoted title at key ${id}. What kind of experience or subject is the title primarily offering?`,
			criteria: watchCriteria,
		}]));
		return { ...request, questions: { ...request.questions, ...topics } };
	},
	readScore(id: string, answers: Record<string, unknown>) {
		const framing = readJevProbability(answers[id]);
		const answer = answers[id + "_topic"];
		if (framing === undefined || !answer || typeof answer !== "object" || !("type" in answer) || answer.type !== "choice"
			|| !("probabilities" in answer) || !answer.probabilities || typeof answer.probabilities !== "object") return;
		const probabilities = answer.probabilities as Record<string, unknown>;
		const values = Object.keys(watchCriteria).map((key) => Object.hasOwn(probabilities, key) && probabilities[key]);
		if (!values.every((value): value is number => typeof value === "number" && value >= 0 && value <= 1)
			|| Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > 0.01) return;
		return Math.max(framing, values[0]);
	},
};

export const normalCandidates = {
	"single-question": { cutoff: 0.86, scoring: singleQuestionScoring },
	"normal-topics": { cutoff: 0.83, scoring: normalTopicsScoring },
	"normal-watch": { cutoff: 0.83, scoring: normalWatchScoring },
};

export function isNormalCandidate(value: unknown): value is keyof typeof normalCandidates {
	return typeof value === "string" && Object.hasOwn(normalCandidates, value);
}
