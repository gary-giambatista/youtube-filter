import { BATCH_SIZE, CLASSIFY, readDecision, type ClassificationRequest } from "../shared/classification";
import { PILOT_BATCH_SIZE, PILOT_COLLECT } from "../shared/pilot";
import { BLUR_LEVELS, readSettings, SETTINGS_KEY, type Settings } from "../shared/settings";
import { extractVideo, feedVideos, FEED_ELEMENTS, findFeed, findShorts, isRecommendationRoute, SURFACES, type Video } from "./youtube";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_PILOT__: boolean;

const filterClasses = [...BLUR_LEVELS.map((level) => `yt-neg-filter-on-${level}`),
	"yt-neg-filter-mouseover-show", "yt-neg-filter-mouseover-hide"];
const shortsClass = "yt-short-filter-on";

type Card = Video & { attempted: boolean; negative?: boolean };

const cards = new Map<Element, Card>();
let shorts = new Set<Element>();
let settings: Settings | undefined;
let feed: Element | undefined;
let route = "";
let frame: number | undefined;
let inFlight = false;

function scheduleScan() {
	frame ??= requestAnimationFrame(scan);
}

function clearFeed() {
	for (const element of cards.keys()) element.classList.remove(...filterClasses);
	for (const element of shorts) element.classList.remove(shortsClass);
	cards.clear();
	shorts.clear();
}

function scan() {
	frame = undefined;
	if (!settings) return;

	const activeFeed = findFeed(location.pathname);
	const activeRoute = location.pathname + location.search;
	if (activeFeed !== feed || activeRoute !== route) {
		clearFeed();
		feed = activeFeed;
		route = activeRoute;
	}
	if (!feed) return;

	const visibleShorts = settings.shorts ? findShorts(feed) : new Set<Element>();
	for (const element of shorts) {
		if (!visibleShorts.has(element)) element.classList.remove(shortsClass);
	}
	for (const element of visibleShorts) element.classList.add(shortsClass);
	shorts = visibleShorts;

	const found = new Set<Element>();
	const pending = new Set<string>();
	for (const { element, video } of feedVideos(feed)) {
		if (shorts.has(element)) continue;

		found.add(element);
		let card = cards.get(element);
		if (card?.id !== video.id || card.title !== video.title) {
			card = { ...video, attempted: false };
			cards.set(element, card);
		}
		applySettings(element, card, settings);
		if (__YOUFILTER_MOCK__ && settings.negativity && !card.attempted && pending.size < BATCH_SIZE) pending.add(card.title);
	}
	for (const element of cards.keys()) {
		if (found.has(element)) continue;
		element.classList.remove(...filterClasses);
		cards.delete(element);
	}
	if (!inFlight && pending.size) void classify(pending, route);
}

function applySettings(element: Element, card: Card, preferences: Settings) {
	const negative = preferences.negativity && card.negative === true;
	const blurClass = negative ? `yt-neg-filter-on-${preferences.blur}` : undefined;
	const previewClass = negative ? `yt-neg-filter-mouseover-${preferences.preview}` : undefined;
	for (const filterClass of filterClasses) {
		element.classList.toggle(filterClass, filterClass === blurClass || filterClass === previewClass);
	}
}

async function classify(pending: Set<string>, requestRoute: string) {
	inFlight = true;
	const batch = Array.from(cards).filter(([, card]) => !card.attempted && pending.has(card.title));
	for (const [, card] of batch) card.attempted = true;
	try {
		const request: ClassificationRequest = { type: CLASSIFY, titles: Array.from(pending) };
		const response: unknown = await chrome.runtime.sendMessage(request);
		if (requestRoute !== location.pathname + location.search) return;
		for (const [element, card] of batch) {
			if (cards.get(element) !== card || !feed?.contains(element)) continue;
			const current = extractVideo(element);
			if (current?.id === card.id && current.title === card.title) {
				card.negative = readDecision(response, card.title);
			}
		}
	} catch {
		// A sleeping or reloaded worker can drop a message. Pending cards stay visible.
	} finally {
		inFlight = false;
		scheduleScan();
	}
}

function updateSettings(preferences: Settings) {
	if (preferences.negativity && !settings?.negativity) {
		for (const card of cards.values()) {
			if (card.negative === undefined) card.attempted = false;
		}
	}
	settings = preferences;
	scheduleScan();
}

chrome.storage.onChanged.addListener((changes, area) => {
	if (area === "local" && SETTINGS_KEY in changes) updateSettings(readSettings(changes[SETTINGS_KEY].newValue));
});
void chrome.storage.local.get(SETTINGS_KEY).then(
	(stored) => { if (!settings) updateSettings(readSettings(stored[SETTINGS_KEY])); },
	() => { if (!settings) updateSettings(readSettings(undefined)); },
);

if (__YOUFILTER_PILOT__) {
	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (message !== PILOT_COLLECT || sender.id !== chrome.runtime.id
			|| sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		const currentFeed = findFeed(location.pathname);
		const titles = new Set<string>();
		const aboveViewport = new Set<string>();
		if (currentFeed) {
			const shortCards = findShorts(currentFeed);
			for (const { element, video } of feedVideos(currentFeed)) {
				if (shortCards.has(element)) continue;
				if (element.getBoundingClientRect().bottom < 0) {
					if (aboveViewport.size < PILOT_BATCH_SIZE) aboveViewport.add(video.title);
					continue;
				}
				titles.add(video.title);
				if (titles.size >= PILOT_BATCH_SIZE) break;
			}
		}
		sendResponse([...new Set([...titles, ...aboveViewport])].slice(0, PILOT_BATCH_SIZE));
	});
}

document.addEventListener("yt-navigate-finish", scheduleScan);
window.addEventListener("popstate", scheduleScan);
window.addEventListener("pageshow", scheduleScan);

const observer = new MutationObserver((records) => {
	if (!isRecommendationRoute(location.pathname) && !feed) return;
	if (!feed || !feed.isConnected || route !== location.pathname + location.search) {
		scheduleScan();
		return;
	}
	for (const record of records) {
		const target = record.target instanceof Element ? record.target : record.target.parentElement;
		if (target?.closest(FEED_ELEMENTS) && feed.contains(target)) {
			scheduleScan();
			return;
		}
		if (record.type === "attributes" && target?.contains(feed)) {
			scheduleScan();
			return;
		}
		for (const node of [...record.addedNodes, ...record.removedNodes]) {
			if (node instanceof Element && (node.matches(`${SURFACES}, ${FEED_ELEMENTS}`) || node.querySelector(`${SURFACES}, ${FEED_ELEMENTS}`))) {
				scheduleScan();
				return;
			}
		}
	}
});
observer.observe(document.documentElement, {
	childList: true,
	subtree: true,
	characterData: true,
	attributes: true,
	attributeFilter: ["href", "title", "hidden", "page-subtype"],
});
