const HOME = 'ytd-browse[page-subtype="home"]';
const WATCH = "ytd-watch-flexy";
export const SURFACES = `${HOME}, ${WATCH}, ytd-rich-grid-renderer, #related, ytd-watch-next-secondary-results-renderer`;

export const CARDS = "ytd-rich-item-renderer, ytd-compact-video-renderer, yt-lockup-view-model";
const EXCLUDED = "ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, yt-promoted-card, ytd-radio-renderer, ytd-playlist-renderer";
const SHORTS = "ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, yt-shorts-lockup-view-model, ytd-reel-item-renderer";
const SHORTS_LINKS = 'a[href^="/shorts/"], a[href^="https://www.youtube.com/shorts/"]';
export const WATCH_LINKS = 'a[href^="/watch?"], a[href^="https://www.youtube.com/watch?"]';
export const VIDEO_TITLES = '[id="video-title"], a[id="video-title-link"], h3 a';
const SHELVES = "ytd-reel-shelf-renderer, ytd-rich-shelf-renderer, grid-shelf-view-model, yt-grid-shelf-view-model";
export const FEED_ELEMENTS = `${CARDS}, ${SHELVES}, ${SHORTS}, ${SHORTS_LINKS}`;
const VIDEO_ID = /^[\w-]{11}$/;
const PLAYBACK_AND_REFERRAL_PARAMS = ["t", "start", "end", "si", "feature", "pp", "ab_channel"];
let lastWatchRoute: { search: string; key: string } | undefined;

export type Video = { id: string; title: string };

export function isRecommendationRoute(path: string) {
	return path === "/" || path === "/watch";
}

export function recommendationRouteKey({ pathname, search }: Pick<Location, "pathname" | "search">) {
	if (pathname !== "/watch") return pathname + search;
	if (lastWatchRoute?.search === search) return lastWatchRoute.key;

	const query = new URLSearchParams(search);
	let key = pathname + search;
	if (VIDEO_ID.test(query.get("v") ?? "")) {
		for (const param of PLAYBACK_AND_REFERRAL_PARAMS) query.delete(param);
		query.sort();
		key = pathname + "?" + query.toString();
	}
	lastWatchRoute = { search, key };
	return key;
}

export function findFeed(path: string) {
	const selectors = path === "/" ? [`${HOME} ytd-rich-grid-renderer`, HOME]
		: path === "/watch" ? [
			`${WATCH} #related`,
			`${WATCH} ytd-watch-next-secondary-results-renderer`,
			`${WATCH} #secondary ytd-item-section-renderer:has(ytd-compact-video-renderer)`,
		]
		: [];
	for (const selector of selectors) {
		const visible = Array.from(document.querySelectorAll(selector)).find((element) => !element.closest("[hidden]"));
		if (visible) return visible;
	}
}

export function findShorts(feed: Element): Set<Element> {
	const elements = new Set<Element>();
	for (const shelf of feed.querySelectorAll(SHELVES)) {
		if (shelf.matches("ytd-reel-shelf-renderer") || (shelf.querySelector(`${SHORTS}, ${SHORTS_LINKS}`) && !shelf.querySelector(WATCH_LINKS))) {
			elements.add(shelf);
		}
	}
	for (const short of feed.querySelectorAll(`${SHORTS}, ${SHORTS_LINKS}`)) {
		const card = short.closest(CARDS);
		const target = card && !card.querySelector(WATCH_LINKS) ? card : short.closest(SHORTS) ?? short;
		if (feed.contains(target)) elements.add(target);
	}
	return elements;
}

export function extractVideo(card: Element, matchingTitles?: ReadonlySet<string>): Video | undefined {
	if (card.closest(`${EXCLUDED}, [hidden]`) || card.querySelector("yt-promoted-card") || card.matches(SHORTS)) return;
	const titleNode = card.querySelector(VIDEO_TITLES);
	const title = titleNode?.getAttribute("title")?.trim() || titleNode?.textContent?.trim();
	if (!title || title.length > 500 || (matchingTitles && !matchingTitles.has(title))) return;

	const link = titleNode?.closest<HTMLAnchorElement>("a[href]") ?? card.querySelector<HTMLAnchorElement>(WATCH_LINKS);
	const href = link?.href;
	if (!href || !URL.canParse(href)) return;
	const url = new URL(href);
	const id = url.searchParams.get("v");
	if (url.origin !== "https://www.youtube.com" || url.pathname !== "/watch" || !id || !VIDEO_ID.test(id)) return;

	return { id, title };
}

export function* feedCards(feed: Element) {
	for (const element of feed.querySelectorAll(CARDS)) {
		const parentCard = element.parentElement?.closest(CARDS);
		if (parentCard && feed.contains(parentCard)) continue;
		yield element;
	}
}

export function* feedVideos(feed: Element) {
	for (const element of feedCards(feed)) {
		const video = extractVideo(element);
		if (video) yield { element, video };
	}
}
