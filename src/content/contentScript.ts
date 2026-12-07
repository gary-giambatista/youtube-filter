import { BATCH_SIZE, CLASSIFY, readDecision, type ClassificationRequest } from "../shared/classification";
import { BLUR_LEVELS, readSettings, SETTINGS_KEY, type Settings } from "../shared/settings";
import { initializePilotPagePreview } from "./pilotPagePreview";
import { extractVideo, feedVideos, FEED_ELEMENTS, findFeed, findShorts, isRecommendationRoute,
	recommendationRouteKey, SURFACES, VIDEO_TITLES, type Video } from "./youtube";

declare const __YOUFILTER_MOCK__: boolean;
declare const __YOUFILTER_AUTOMATIC__: boolean;

const filterClasses = [...BLUR_LEVELS.map((level) => `yt-neg-filter-on-${level}`),
	"yt-neg-filter-mouseover-show", "yt-neg-filter-mouseover-hide"];
const shortsClass = "yt-short-filter-on";
const readsVideoTitles = __YOUFILTER_MOCK__ || __YOUFILTER_AUTOMATIC__;

type Card = Video & { attempted: boolean; negative?: boolean };

const cards = new Map<Element, Card>();
let shorts = new Set<Element>();
let settings: Settings | undefined;
let feed: Element | undefined;
let route = "";
let frame: number | undefined;
let inFlight = false;
const pilotPreview = __YOUFILTER_AUTOMATIC__ ? initializePilotPagePreview() : undefined;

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
	const activeRoute = recommendationRouteKey(location);
	const discoveredShorts = settings.shorts && activeFeed ? findShorts(activeFeed) : undefined;
	pilotPreview?.synchronize(activeFeed, activeRoute, discoveredShorts);
	if (activeFeed !== feed || activeRoute !== route) {
		clearFeed();
		feed = activeFeed;
		route = activeRoute;
	}
	if (!feed) return;

	const visibleShorts = discoveredShorts ?? new Set<Element>();
	for (const element of shorts) {
		if (!visibleShorts.has(element)) element.classList.remove(shortsClass);
	}
	for (const element of visibleShorts) element.classList.add(shortsClass);
	shorts = visibleShorts;

	if (!__YOUFILTER_MOCK__) return;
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
		if (settings.negativity && !card.attempted && pending.size < BATCH_SIZE) pending.add(card.title);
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
		if (requestRoute !== recommendationRouteKey(location)) return;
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

document.addEventListener("yt-navigate-finish", scheduleScan);
window.addEventListener("popstate", scheduleScan);
window.addEventListener("pageshow", scheduleScan);

const observer = new MutationObserver((records) => {
	if (!isRecommendationRoute(location.pathname) && !feed) return;
	if (!feed || !feed.isConnected || route !== recommendationRouteKey(location)) {
		scheduleScan();
		return;
	}
	for (const record of records) {
		const target = record.target instanceof Element ? record.target : record.target.parentElement;
		const changedNodes = [...record.addedNodes, ...record.removedNodes];
		if (record.attributeName === "title" && !target?.matches(VIDEO_TITLES)) continue;
		const textOnly = record.type === "characterData"
			|| (record.type === "childList" && !changedNodes.some((node) => node instanceof Element));
		if (textOnly && !(readsVideoTitles && target?.closest(VIDEO_TITLES))) continue;
		if (target?.closest(FEED_ELEMENTS) && feed.contains(target)) {
			scheduleScan();
			return;
		}
		if (record.type === "attributes" && target?.contains(feed)) {
			scheduleScan();
			return;
		}
		for (const node of changedNodes) {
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
	characterData: readsVideoTitles,
	attributes: true,
	attributeFilter: ["href", "hidden", "page-subtype", ...(readsVideoTitles ? ["title"] : [])],
});
