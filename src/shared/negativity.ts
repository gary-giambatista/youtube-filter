export const NEGATIVITY_MATCH_STRENGTHS = {
	weak: 0.95,
	normal: 0.89,
	strong: 0.86,
} as const;

export const NEGATIVITY_CONTEXT_LIMIT = 0.60;

export type NegativityStrength = keyof typeof NEGATIVITY_MATCH_STRENGTHS;
export type NegativityScore = { negativity: number; context?: number };

export const PUBLIC_NEGATIVITY_MATCH_STRENGTHS = {
	weak: 0.89,
	normal: 0.83,
	strong: 0.80,
} satisfies Record<NegativityStrength, number>;

export function readNegativityStrength(value: unknown): NegativityStrength {
	return value === "weak" || value === "strong" ? value : "normal";
}

export function matchesNegativity(
	negativity: number | undefined,
	context: number | undefined,
	threshold: number,
	contextLimit = NEGATIVITY_CONTEXT_LIMIT,
): boolean {
	return negativity !== undefined && context !== undefined
		&& negativity >= threshold && context < contextLimit;
}

export function matchesScoredNegativity(score: NegativityScore | undefined, strength: NegativityStrength): boolean {
	if (!score) return false;
	if (score.context === undefined) return score.negativity >= PUBLIC_NEGATIVITY_MATCH_STRENGTHS[strength];
	return matchesNegativity(score.negativity, score.context, NEGATIVITY_MATCH_STRENGTHS[strength]);
}
