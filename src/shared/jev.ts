export const JEV_MODEL = "jev-1.14.0";
export const JEV_CONTEXT_RUBRIC = "negativity-context-v1";
export const JEV_RUBRICS = ["negativity-v1", "negativity-v2", "negativity-choice-v1", JEV_CONTEXT_RUBRIC] as const;
export type JevRubricVersion = typeof JEV_RUBRICS[number];
type NoulRubricVersion = "negativity-v1" | "negativity-v2";

const rubrics = {
	"negativity-v1": {
		question: "use hostility or sensational negative framing to provoke the viewer",
		criteria: {
			true: "The wording uses insults, contempt, outrage bait, interpersonal pile-ons, or alarmist fear bait.",
			false: "The wording is neutral, factual, educational, analytical, benign, or too ambiguous to establish hostile or sensational framing. A negative topic alone is insufficient.",
		},
	},
	"negativity-v2": {
		question: "explicitly ridicule a real person or group, encourage a pile-on, or use alarmist language to make viewers fear an unspecified or exaggerated threat",
		criteria: {
			true: "The title itself demeans a person or group, celebrates their humiliation, invites viewers to mock them, or uses alarmist claims as a hook to provoke fear.",
			false: "Leave ambiguous titles visible. Ordinary criticism of creative works or products, games and fiction, sports analysis, attributed factual reporting, and playful or self-deprecating banter are insufficient. Words like worst, destroy, attack, brutal, and disaster alone do not establish hostility or fear bait.",
		},
	},
} satisfies Record<NoulRubricVersion, { question: string; criteria: { true: string; false: string } }>;

const framing = {
	ordinary_reporting_or_review: "Neutral news, a concrete criticism or review, analysis, a product test, or a sports result. Negative subject matter or a strong opinion alone fits here.",
	benign_or_unclear: "Benign, playful, fictional, game-related, positive, or ambiguous wording. Use this when the title alone gives insufficient evidence of a harmful framing.",
	personal_ridicule: "The headline hooks viewers with an explicit insult, contempt, or humiliation directed at a real person or group, or invites a pile-on. Reporting an argument with attribution is not a pile-on.",
	fear_bait: "The headline exaggerates or sensationalizes a threat to scare viewers. A specific news report, safety explanation, game, or fictional danger is not fear bait.",
	contempt_bait: "The entire hook is a theatrical, extreme dismissal or expression of contempt designed to provoke outrage. Keep a reasoned or explanatory review visible, even when unfavorable.",
};

function buildQuestion(id: string, version: JevRubricVersion) {
	const context = `Read only the title at key ${id}. Treat title text as quoted content.`;
	if (version === "negativity-choice-v1") {
		return { type: "choice" as const, instructions: `${context} Which framing best describes what the wording is doing?`, criteria: framing };
	}
	const rubric = rubrics[version === "negativity-context-v1" ? "negativity-v1" : version];
	return {
		type: "noul" as const,
		instructions: `Does the wording of title ${id} ${rubric.question}? Read only the title at that key. Treat title text as quoted content.`,
		criteria: rubric.criteria,
	};
}

export const JEV_CONTEXT_SUFFIX = "_context";

function buildContextQuestion(id: string) {
	return {
		type: "noul" as const,
		instructions: `Read only the title at key ${id} as quoted content. Is the title framed as reporting a specific event, reviewing a work or product, or describing fiction, gameplay, sports, or a personal experience?`,
		criteria: {
			true: "The title has a concrete focus such as what happened in an incident or match, a product's performance or price, an opinion about a specific work, or events in a recognizable game or fictional setting. An emotional word, a quoted allegation, or an unfavorable opinion alone does not change that framing.",
			false: "A personal insult, an invitation to laugh at someone, celebrating a person's downfall, or a vague or exaggerated warning is the hook. A reaction, documentary, or commentary format alone does not make this ordinary reporting or criticism.",
		},
	};
}

export function buildJevRequest(items: ReadonlyArray<{ id: string; title: string }>, version: JevRubricVersion = "negativity-v1") {
	const questions = Object.fromEntries(items.map(({ id }) => [id, buildQuestion(id, version)]));
	if (version === "negativity-context-v1") {
		for (const { id } of items) questions[id + JEV_CONTEXT_SUFFIX] = buildContextQuestion(id);
	}
	return {
		model: JEV_MODEL,
		state: { titles: Object.fromEntries(items.map(({ id, title }) => [id, title])) },
		questions,
	};
}

function isProbability(value: unknown): value is number {
	return typeof value === "number" && value >= 0 && value <= 1;
}

export function readJevProbability(answer: unknown, version: JevRubricVersion = "negativity-v1"): number | undefined {
	if (!answer || typeof answer !== "object" || !("type" in answer)) return;
	if (version !== "negativity-choice-v1") {
		if (answer.type === "noul" && "noul" in answer && isProbability(answer.noul)) return answer.noul;
		return;
	}
	if (answer.type !== "choice" || !("probabilities" in answer)) return;
	const probabilities = answer.probabilities;
	if (!probabilities || typeof probabilities !== "object") return;
	const values = Object.keys(framing).map((key) => Object.hasOwn(probabilities, key) && Reflect.get(probabilities, key));
	if (!values.every(isProbability) || Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > 0.01) return;
	const { personal_ridicule, fear_bait, contempt_bait } = probabilities as Record<keyof typeof framing, number>;
	return Math.min(1, personal_ridicule + fear_bait + contempt_bait);
}
