export const DEFAULT_RETRY_AFTER_SECONDS = 3;

export function retryAfterSeconds(value: string | null, now = Date.now()): number | undefined {
	value = value?.trim() ?? null;
	if (!value) return;
	// Accept fractional delays as well as HTTP delta-seconds and dates.
	const numeric = /^\d+(?:\.\d+)?$/.test(value);
	if (!numeric && !/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun)/i.test(value)) return;
	const date = / GMT$/i.test(value) ? value : value + " GMT";
	const seconds = numeric ? Number(value) : (Date.parse(date) - now) / 1_000;
	const delay = Math.max(1, Math.ceil(seconds));
	if (Number.isSafeInteger(now + delay * 1_000)) return delay;
}
