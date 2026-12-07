import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "../shared/jev";
import type { PilotRow } from "../shared/pilot";

const STORAGE_KEY = "pilotScoreCacheV1";
const TTL_MS = 5 * 60_000;
const MAX_ENTRIES = 256;

type Entry = { score: NonNullable<PilotRow["score"]>; expiresAt: number };
type Cache = { scope: string; entries: Record<string, Entry> };

let pendingWrite = Promise.resolve();

async function digest(value: string) {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readSnapshot() {
	const stored = await chrome.storage.session.get(STORAGE_KEY);
	return stored[STORAGE_KEY] as Cache | undefined;
}

async function readCache(scope: string): Promise<Cache["entries"]> {
	const cache = await readSnapshot();
	if (cache?.scope !== scope || !cache.entries) return {};
	const now = Date.now();
	return Object.fromEntries(Object.entries(cache.entries).filter(([, entry]) => entry.expiresAt > now));
}

function updateCache(scope: string, update: (entries: Cache["entries"]) => Cache["entries"]) {
	pendingWrite = pendingWrite.then(async () => {
		const entries = update(await readCache(scope));
		const latest = Object.entries(entries).sort(([, a], [, b]) => b.expiresAt - a.expiresAt).slice(0, MAX_ENTRIES);
		await chrome.storage.session.set({ [STORAGE_KEY]: { scope, entries: Object.fromEntries(latest) } satisfies Cache });
	}).catch(() => {});
	return pendingWrite;
}

export function pilotScoreCacheScope(scoreUrl: string, token?: string) {
	return digest(JSON.stringify([scoreUrl, JEV_MODEL, JEV_CONTEXT_RUBRIC, token]));
}

export async function openPilotScoreCache(scope: string, titles: string[]) {
	const keys = new Map(await Promise.all(titles.map(async (title) => {
		const key = await digest(JSON.stringify([scope, title]));
		return [title, key] as const;
	})));
	const entries: Cache["entries"] = await readCache(scope).catch(() => ({}));
	const scores = new Map<string, NonNullable<PilotRow["score"]>>();
	for (const [title, key] of keys) {
		const entry = entries[key];
		if (entry) scores.set(title, entry.score);
	}
	return {
		scores,
		save(rows: PilotRow[]) {
			const expiresAt = Date.now() + TTL_MS;
			const additions: Cache["entries"] = {};
			for (const { title, score } of rows) {
				const key = keys.get(title);
				if (key && score) additions[key] = { score, expiresAt };
			}
			if (Object.keys(additions).length) return updateCache(scope, (current) => ({ ...current, ...additions }));
		},
		clear() {
			pendingWrite = pendingWrite.then(async () => {
				const cache = await readSnapshot();
				if (cache?.scope === scope) await chrome.storage.session.remove(STORAGE_KEY);
			}).catch(() => {});
			return pendingWrite;
		},
	};
}
