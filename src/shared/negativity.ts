export const NEGATIVITY_MATCH_STRENGTHS = {
	weak: 0.95,
	normal: 0.89,
	strong: 0.86,
} as const;

export const NEGATIVITY_CONTEXT_LIMIT = 0.60;

export type NegativityStrength = keyof typeof NEGATIVITY_MATCH_STRENGTHS;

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
