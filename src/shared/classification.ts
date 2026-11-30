export const CLASSIFY = "classifyVideoTitles";
export const BATCH_SIZE = 8;

export type Classification =
	| { status: "ok"; negative: boolean }
	| { status: "unavailable" };

export type ClassificationRequest = { type: typeof CLASSIFY; titles: string[] };
export type ClassificationResponse = { results: Record<string, Classification> };

export function isClassificationRequest(value: unknown): value is ClassificationRequest {
	if (!value || typeof value !== "object" || !("type" in value) || value.type !== CLASSIFY) return false;
	return "titles" in value && Array.isArray(value.titles)
		&& value.titles.length > 0 && value.titles.length <= BATCH_SIZE
		&& value.titles.every((title) => typeof title === "string" && title.trim().length > 0 && title.length <= 500);
}

export function readDecision(response: unknown, title: string): boolean | undefined {
	if (!response || typeof response !== "object" || !("results" in response)) return;
	const { results } = response;
	if (!results || typeof results !== "object" || !Object.hasOwn(results, title)) return;
	const result: unknown = Reflect.get(results, title);
	if (result && typeof result === "object" && "status" in result && result.status === "ok"
		&& "negative" in result && typeof result.negative === "boolean") {
		return result.negative;
	}
}
