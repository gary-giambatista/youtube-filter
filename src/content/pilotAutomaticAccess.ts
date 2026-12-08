import { isPilotToken, PILOT_AUTO_CHANGED, PILOT_AUTO_CONFIRM, PILOT_AUTO_SCORE, PILOT_AUTO_SET, PILOT_AUTO_STATE,
	PILOT_TOKEN_KEY, readPilotTitles, type PilotResponse } from "../shared/pilot";
import { rememberScoredTitles } from "../shared/pilotReviewStorage";
import { isRecommendationRoute } from "./youtube";

declare const __YOUFILTER_PILOT__: boolean;

type Grant = { id: string; token?: string };
const storageKey = (tabId: number) => `pilotAutomatic:${tabId}`;

function isTabId(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isYouTubeFrame(sender: chrome.runtime.MessageSender) {
	return sender.frameId === 0 && sender.url?.startsWith("https://www.youtube.com/");
}

async function readGrant(tabId: number): Promise<Grant | undefined> {
	const key = storageKey(tabId);
	const value: unknown = (await chrome.storage.session.get(key))[key];
	if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string") return;
	if (!__YOUFILTER_PILOT__) return { id: value.id };
	if ("token" in value && isPilotToken(value.token)) return { id: value.id, token: value.token };
}

export function initializePilotAutomaticAccess(score: (
	titles: string[], token: string | undefined, incognito: boolean, hasConsent: () => Promise<boolean>,
) => Promise<PilotResponse>) {
	async function configure(tabId: number, enabled: boolean, token: unknown) {
		const key = storageKey(tabId);
		if (!enabled) {
			await chrome.storage.session.remove(key);
			await chrome.tabs.sendMessage(tabId, { type: PILOT_AUTO_CHANGED, enabled: false }, { frameId: 0 }).catch(() => {});
			return false;
		}
		const pilotToken = __YOUFILTER_PILOT__ && isPilotToken(token) ? token : undefined;
		if (__YOUFILTER_PILOT__ && !pilotToken) return null;
		const grant: Grant = { id: crypto.randomUUID(), ...(pilotToken && { token: pilotToken }) };
		await chrome.storage.session.set({ [key]: grant });
		const accepted = await chrome.tabs.sendMessage(tabId, { type: PILOT_AUTO_CHANGED, enabled: true }, { frameId: 0 })
			.catch(() => false);
		if (accepted === true) {
			if (pilotToken) await chrome.storage.session.set({ [PILOT_TOKEN_KEY]: pilotToken });
			return true;
		}
		if ((await readGrant(tabId))?.id === grant.id) await chrome.storage.session.remove(key);
		return null;
	}

	async function scorePage(tabId: number, batchId: string, titles: string[], incognito: boolean) {
		const grant = await readGrant(tabId);
		if (!grant) return null;
		const hasConsent = async () => (await readGrant(tabId))?.id === grant.id;
		const authorizeUpload = async () => {
			const stillRequested = await chrome.tabs.sendMessage(tabId, { type: PILOT_AUTO_CONFIRM, batchId }, { frameId: 0 })
				.catch(() => false);
			return stillRequested === true && await hasConsent();
		};
		const result = await score(titles, grant.token, incognito, authorizeUpload);
		if (!await hasConsent()) return null;
		if (__YOUFILTER_PILOT__ && "rows" in result) {
			await rememberScoredTitles(result.rows.flatMap(({ title, score }) => score ? [title] : []));
		}
		return await hasConsent() ? result : null;
	}

	chrome.tabs.onRemoved.addListener((tabId) => {
		void chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
	});
	chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
		if (sender.id !== chrome.runtime.id || !message || typeof message !== "object" || !("type" in message)) return;
		const popup = sender.url === chrome.runtime.getURL("src/popup/popup.html");
		const tabId = popup ? ("tabId" in message ? message.tabId : undefined) : sender.tab?.id;
		if (!isTabId(tabId) || (!popup && !isYouTubeFrame(sender))) return;
		if (message.type === PILOT_AUTO_STATE) {
			void readGrant(tabId).then(Boolean, () => false).then(reply);
			return true;
		}
		if (message.type === PILOT_AUTO_SET && popup && "enabled" in message && typeof message.enabled === "boolean") {
			void configure(tabId, message.enabled, "token" in message ? message.token : undefined).catch(() => null).then(reply);
			return true;
		}
		if (message.type === PILOT_AUTO_SCORE && !popup && sender.url && isRecommendationRoute(new URL(sender.url).pathname)
			&& "titles" in message && "batchId" in message && typeof message.batchId === "string") {
			const titles = readPilotTitles(message.titles);
			if (!titles?.length) return;
			void scorePage(tabId, message.batchId, titles, sender.tab?.incognito === true).catch(() => null).then(reply);
			return true;
		}
	});
}
