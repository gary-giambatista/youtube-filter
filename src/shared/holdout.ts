export const HOLDOUT_SCHEMA = "youfilter-holdout-v1";

export type HoldoutLabel = "keep" | "flag";
export type HoldoutItem = { title: string; label: HoldoutLabel };

export function titleIdentity(title: string) {
	return title.trim().replace(/\s+/gu, " ").toLowerCase();
}

export function readHoldoutItem(value: unknown): HoldoutItem | undefined {
	if (!value || typeof value !== "object" || !("title" in value) || !("label" in value)) return;
	if (typeof value.title !== "string" || value.title.length > 500 || !value.title.trim()) return;
	if (value.label !== "keep" && value.label !== "flag") return;
	return { title: value.title.trim(), label: value.label };
}

export function readHoldout(value: unknown): HoldoutItem[] {
	if (!value || typeof value !== "object" || !("schema" in value) || value.schema !== HOLDOUT_SCHEMA
		|| !("items" in value) || !Array.isArray(value.items)) {
		throw new Error("Expected a YouFilter holdout JSON export.");
	}
	const identities = new Set<string>();
	return (value.items as unknown[]).map((entry, index) => {
		const item = readHoldoutItem(entry);
		if (!item) throw new Error(`Invalid holdout item ${index + 1}.`);
		const identity = titleIdentity(item.title);
		if (identities.has(identity)) throw new Error(`Duplicate holdout title at item ${index + 1}.`);
		identities.add(identity);
		return item;
	});
}
