import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "../shared/jev";
import type { PilotRow, ScoringRubric } from "../shared/pilot";

const STORAGE_KEY = "pilotScoreCacheV1";
const TTL_MS = 24 * 60 * 60_000;
const MAX_ENTRIES = 2_048;

type Entry = { score: NonNullable<PilotRow["score"]>; expiresAt: number };
type Cache = { scope: string; entries: Record<string, Entry> };

let pendingWrite = Promise.resolve();

async function digest(value: string) {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function readSnapshot(storage: chrome.storage.StorageArea) {
	const stored = await storage.get(STORAGE_KEY);
	return stored[STORAGE_KEY] as Cache | undefined;
}

async function readCache(storage: chrome.storage.StorageArea, scope: string): Promise<Cache["entries"]> {
	const cache = await readSnapshot(storage);
	if (cache?.scope !== scope || !cache.entries) return {};
	const now = Date.now();
	return Object.fromEntries(Object.entries(cache.entries).filter(([, entry]) => entry.expiresAt > now));
}

function updateCache(storage: chrome.storage.StorageArea, scope: string, additions: Cache["entries"]) {
	pendingWrite = pendingWrite.then(async () => {
		let entries = { ...await readCache(storage, scope), ...additions };
		const pairs = Object.entries(entries);
		if (pairs.length > MAX_ENTRIES) {
			pairs.sort(([, a], [, b]) => b.expiresAt - a.expiresAt);
			entries = Object.fromEntries(pairs.slice(0, MAX_ENTRIES));
		}
		await storage.set({ [STORAGE_KEY]: { scope, entries } satisfies Cache });
	}).catch(() => {});
	return pendingWrite;
}

export function pilotScoreCacheScope(scoreUrl: string, token: string | undefined, incognito: boolean, rubric: ScoringRubric = JEV_CONTEXT_RUBRIC) {
	return digest(JSON.stringify([scoreUrl, JEV_MODEL, rubric, token, incognito]));
}

export async function openPilotScoreCache(scope: string, titles: string[], incognito: boolean) {
	const storage = incognito ? chrome.storage.session : chrome.storage.local;
	const keys = new Map(await Promise.all(titles.map(async (title) => {
		const key = await digest(JSON.stringify([scope, title]));
		return [title, key] as const;
	})));
	const entries: Cache["entries"] = await readCache(storage, scope).catch(() => ({}));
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
			if (Object.keys(additions).length) return updateCache(storage, scope, additions);
		},
		clear() {
			pendingWrite = pendingWrite.then(async () => {
				const cache = await readSnapshot(storage);
				if (cache?.scope === scope) await storage.remove(STORAGE_KEY);
			}).catch(() => {});
			return pendingWrite;
		},
	};
}
