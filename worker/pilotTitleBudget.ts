import { PILOT_BATCH_SIZE } from "../src/shared/pilot.ts";

const UTC_DAY_MS = 86_400_000;
const COUNTER_KEY = "daily-title-count";

type DailyCount = { day: number; used: number };
type BudgetEnv = { PILOT_DAILY_TITLE_LIMIT?: string; PUBLIC_DAILY_TITLE_LIMIT?: string; SCORING_MODE?: string };
type Storage = {
	kv: {
		get(key: string): DailyCount | undefined;
		put(key: string, value: DailyCount): void;
	};
	transactionSync<T>(callback: () => T): T;
};

export class PilotTitleBudget {
	private readonly storage: Storage;
	private readonly env: BudgetEnv;

	constructor(state: { storage: Storage }, env: BudgetEnv) {
		this.storage = state.storage;
		this.env = env;
	}

	async fetch(request: Request) {
		if (request.method !== "POST") return new Response(null, { status: 405 });
		const count = Number(await request.text());
		if (!Number.isSafeInteger(count) || count < 1 || count > PILOT_BATCH_SIZE) {
			return new Response(null, { status: 400 });
		}
		const limit = Number(this.env.SCORING_MODE === "public" ? this.env.PUBLIC_DAILY_TITLE_LIMIT : this.env.PILOT_DAILY_TITLE_LIMIT);
		if (!Number.isSafeInteger(limit) || limit < PILOT_BATCH_SIZE) return new Response(null, { status: 503 });

		const now = Date.now();
		const day = Math.floor(now / UTC_DAY_MS);
		const { storage } = this;
		const permitted = storage.transactionSync(() => {
			const previous = storage.kv.get(COUNTER_KEY);
			if (previous && previous.day > day) throw new Error("The pilot budget clock moved backward.");
			const used = previous?.day === day ? previous.used : 0;
			if (count > limit - used) return false;
			storage.kv.put(COUNTER_KEY, { day, used: used + count });
			return true;
		});
		if (permitted) return new Response(null, { status: 204 });
		return new Response(null, {
			status: 429,
			headers: { "Retry-After": String(Math.ceil(((day + 1) * UTC_DAY_MS - now) / 1_000)) },
		});
	}
}
