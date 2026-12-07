import { PILOT_AUTOMATIC_BATCH_LIMIT, PILOT_AUTO_CHANGED, PILOT_AUTO_CONFIRM, PILOT_AUTO_FAILURE, PILOT_AUTO_SCORE, PILOT_AUTO_STATE,
	PILOT_BATCH_SIZE, PILOT_COLLECT, PILOT_PAGE_COUNTS, PILOT_PREVIEW_APPLY, PILOT_PREVIEW_CAPTURE,
	PILOT_PREVIEW_CLEAR, PILOT_PREVIEW_STATE, PILOT_PREVIEW_UPDATE, readPilotCooldown, readPilotPreviewOptions, readPilotPreviewRows,
	type PilotAutomaticFailure, type PilotHoverMode, type PilotPageCounts, type PilotPreviewEffect, type PilotPreviewOptions, type PilotPreviewState } from "../shared/pilot";
import { observePilotAutomaticOptions } from "../shared/pilotAutomaticOptions";
import { matchesNegativity, NEGATIVITY_MATCH_STRENGTHS } from "../shared/negativity";
import { initializePilotHoverPreview } from "./pilotHoverPreview";
import { initializePilotThumbnailBlur } from "./pilotThumbnailBlur";
import { extractVideo, feedCards, findFeed, findShorts, isRecommendationRoute,
	recommendationRouteKey, WATCH_LINKS, type Video } from "./youtube";

declare const __YOUFILTER_PILOT__: boolean;

type Snapshot = { id: string; cards: { element: Element; video: Video }[] };
type PreviewCard = { video: Video; effect: PilotPreviewEffect; button?: HTMLButtonElement };
type ActivePreview = Omit<PilotPreviewState, "id" | "count"> & { snapshot: Snapshot };
const blurClass = "yt-pilot-preview-blur";
const hideClass = "yt-pilot-preview-hide";
const RECOMMENDATION_LOOKAHEAD_PX = 300;
const AUTOMATIC_BATCH_DELAY_MS = 125;

function* availableCardElements(feed: Element | undefined, discoveredShorts?: ReadonlySet<Element>) {
	if (!feed) return;
	const shorts = discoveredShorts ?? findShorts(feed);
	for (const element of feedCards(feed)) {
		if (!shorts.has(element)) yield element;
	}
}

function* availableCards(feed: Element | undefined, discoveredShorts?: ReadonlySet<Element>, matchingTitles?: ReadonlySet<string>) {
	for (const element of availableCardElements(feed, discoveredShorts)) {
		const video = extractVideo(element, matchingTitles);
		if (video) yield { element, video };
	}
}

function cardPosition({ top, right, bottom, left, width, height }: DOMRect, viewportBottom: number, viewportRight: number) {
	if (bottom < 0) return "above";
	if (width <= 0 || height <= 0 || right <= 0 || left >= viewportRight
		|| top > viewportBottom + RECOMMENDATION_LOOKAHEAD_PX) return "farther";
	return top <= viewportBottom ? "visible" : "nearby";
}

function* previewCardElements(feed: Element | undefined) {
	const { innerHeight, innerWidth } = window;
	const remaining: Record<"nearby" | "farther" | "above", Element[]> = { nearby: [], farther: [], above: [] };
	for (const element of availableCardElements(feed)) {
		const position = cardPosition(element.getBoundingClientRect(), innerHeight, innerWidth);
		if (position === "visible") yield element;
		else remaining[position].push(element);
	}
	yield* remaining.nearby;
	yield* remaining.farther;
	yield* remaining.above;
}

function collectCards(feed: Element | undefined) {
	const selected = new Map<string, Snapshot["cards"][number]>();
	for (const element of previewCardElements(feed)) {
		const video = extractVideo(element);
		if (!video || selected.has(video.title)) continue;
		selected.set(video.title, { element, video });
		if (selected.size === PILOT_BATCH_SIZE) break;
	}
	return [...selected.values()];
}

function collectAutomaticTitles(feed: Element, attempted: ReadonlySet<string>, revealed: ReadonlySet<string>) {
	const visible = new Set<string>();
	const nearby = new Set<string>();
	const { innerHeight, innerWidth } = window;
	for (const element of availableCardElements(feed)) {
		const position = cardPosition(element.getBoundingClientRect(), innerHeight, innerWidth);
		if (position === "above" || position === "farther") continue;
		if (position === "nearby" && nearby.size >= PILOT_BATCH_SIZE) continue;
		const video = extractVideo(element);
		if (!video || attempted.has(video.title) || revealed.has(video.id)) continue;
		if (position === "visible") {
			visible.add(video.title);
			if (visible.size === PILOT_BATCH_SIZE) break;
		} else {
			nearby.add(video.title);
		}
	}
	return [...new Set([...visible, ...nearby])].slice(0, PILOT_BATCH_SIZE);
}

function sameVideo(video: Video | undefined, captured: Video) {
	return video?.id === captured.id && video.title === captured.title;
}

export function initializePilotPagePreview() {
	let activeFeed: Element | undefined;
	let activeRoute = "";
	let loadedCardCount: { feed: Element; count: number } | undefined;
	let snapshot: Snapshot | undefined;
	let lastAppliedSnapshot: Snapshot | undefined;
	let activePreview: ActivePreview | undefined;
	let automaticEnabled = false;
	let automaticPause: PilotAutomaticFailure["reason"] | "preview" | undefined;
	let automaticTimer: number | undefined;
	let automaticBatch: { id: string; isCurrent: () => boolean; deferred: boolean } | undefined;
	let automaticBatches = 0;
	let automaticRetryAt = 0;
	let automaticPreview: ActivePreview | undefined;
	let automaticOptions: PilotPreviewOptions | undefined;
	const automaticAttempted = new Set<string>();
	let automaticRevision = 0;
	let receivedAutomaticSetting = false;
	let hoverMode: PilotHoverMode = "blur";
	const displayed = new Map<Element, PreviewCard>();
	const revealed = new Set<string>();
	let recovery: { panel: HTMLElement; label: HTMLElement; button: HTMLButtonElement } | undefined;
	const hover = initializePilotHoverPreview((element) => {
		const card = displayed.get(element);
		if (card?.effect === "blur" && stillMatches(element, card.video)) return card.video;
	});
	const updateThumbnailCovers = initializePilotThumbnailBlur();

	function syncThumbnailCovers() {
		updateThumbnailCovers(hoverMode === "blur"
			? [...displayed].filter(([, card]) => card.effect === "blur").map(([element]) => element)
			: []);
	}

	function removePreview(element: Element, card: PreviewCard) {
		element.classList.remove(blurClass, hideClass);
		card.button?.remove();
		displayed.delete(element);
	}

	function reveal(element: Element, card: PreviewCard) {
		revealed.add(card.video.id);
		removePreview(element, card);
		if (card.effect === "blur") {
			hover.refresh();
			syncThumbnailCovers();
		}
	}

	function updateRecovery() {
		const hidden = [...displayed.values()].filter(({ effect }) => effect === "hide").length;
		if (!hidden) {
			recovery?.panel.remove();
			recovery = undefined;
			return;
		}
		if (!recovery) {
			const panel = document.createElement("div");
			panel.className = "yt-pilot-preview-recovery";
			const label = document.createElement("span");
			label.setAttribute("role", "status");
			const button = document.createElement("button");
			button.type = "button";
			button.textContent = "Show";
			button.addEventListener("click", () => {
				synchronize(findFeed(location.pathname), recommendationRouteKey(location));
				let firstRestored: Element | undefined;
				for (const [element, card] of displayed) {
					if (card.effect !== "hide") continue;
					firstRestored ??= element;
					reveal(element, card);
				}
				updateRecovery();
				firstRestored?.querySelector<HTMLAnchorElement>(WATCH_LINKS)?.focus({ preventScroll: true });
			});
			panel.append(label, button);
			recovery = { panel, label, button };
		}
		const count = `${hidden} hidden`;
		if (recovery.label.textContent !== count) {
			recovery.label.textContent = count;
			recovery.button.setAttribute("aria-label", `Show ${hidden} hidden video${hidden === 1 ? "" : "s"}`);
		}
		if (!recovery.panel.isConnected) document.body.append(recovery.panel);
	}

	function clearPreviews() {
		for (const [element, card] of displayed) removePreview(element, card);
		hover.refresh();
		syncThumbnailCovers();
		updateRecovery();
	}

	function stillMatches(element: Element, video: Video) {
		return activeFeed?.contains(element) && sameVideo(extractVideo(element), video);
	}

	function synchronize(feed: Element | undefined, route: string, discoveredShorts?: ReadonlySet<Element>) {
		if (feed !== activeFeed || route !== activeRoute) {
			if (route !== activeRoute) {
				revealed.clear();
				automaticAttempted.clear();
				automaticBatches = 0;
				automaticRetryAt = 0;
				setAutomaticPause(undefined);
				automaticPreview = undefined;
			}
			cancelAutomaticBatch();
			activeFeed = feed;
			activeRoute = route;
			snapshot = undefined;
			lastAppliedSnapshot = undefined;
			activePreview = undefined;
			clearPreviews();
			restoreAutomaticPreview(discoveredShorts);
			scheduleAutomatic();
			return;
		}
		if (activePreview?.automatic) {
			renderPreview(activePreview, discoveredShorts);
			scheduleAutomatic();
			return;
		}
		let removed = false;
		for (const [element, card] of displayed) {
			if (!stillMatches(element, card.video)) {
				removePreview(element, card);
				removed = true;
			} else if (card.button && !element.contains(card.button)) {
				element.append(card.button);
			}
		}
		if (removed) hover.refresh();
		syncThumbnailCovers();
		updateRecovery();
		scheduleAutomatic();
	}

	function pageCounts(): PilotPageCounts | undefined {
		if (!isRecommendationRoute(location.pathname)) return;
		const feed = findFeed(location.pathname);
		const current = feed === activeFeed && activeRoute === recommendationRouteKey(location);
		if (feed && loadedCardCount?.feed !== feed) {
			let count = 0;
			for (const _card of availableCards(feed)) count++;
			loadedCardCount = { feed, count };
		}
		return {
			loadedCards: feed ? loadedCardCount?.count ?? 0 : 0,
			filteredCards: current ? displayed.size : 0,
			automaticallyScoredTitles: current ? automaticPreview?.rows.length ?? 0 : 0,
			automaticBatches: current ? automaticBatches : 0,
		};
	}

	function applyPreview(element: Element, video: Video, effect: PilotPreviewEffect) {
		const card: PreviewCard = { video, effect };
		displayed.set(element, card);
		element.classList.add(effect === "blur" ? blurClass : hideClass);
		if (effect === "hide") return;
		const button = document.createElement("button");
		button.type = "button";
		button.className = "yt-pilot-preview-show";
		button.textContent = "Show this video";
		button.setAttribute("aria-label", `Show video titled ${video.title}`);
		button.addEventListener("click", (event) => {
			event.preventDefault();
			event.stopPropagation();
			synchronize(findFeed(location.pathname), recommendationRouteKey(location));
			if (displayed.get(element) !== card) return;
			reveal(element, card);
			element.querySelector<HTMLAnchorElement>(WATCH_LINKS)?.focus({ preventScroll: true });
		});
		card.button = button;
		element.append(button);
	}

	function renderPreview(preview: ActivePreview, discoveredShorts?: ReadonlySet<Element>) {
		const { effect, hover: mode, strength } = preview.options;
		const threshold = NEGATIVITY_MATCH_STRENGTHS[strength];
		const flagged = new Set(preview.rows.filter(({ score }) =>
			matchesNegativity(score?.negativity, score?.context, threshold)).map(({ title }) => title));
		const wanted = new Map<Element, Video>();
		if (flagged.size) {
			const candidates = preview.automatic ? availableCards(activeFeed, discoveredShorts, flagged) : preview.snapshot.cards;
			for (const { element, video } of candidates) {
				if (flagged.has(video.title) && !revealed.has(video.id) && (preview.automatic || stillMatches(element, video))) {
					wanted.set(element, video);
				}
			}
		}
		for (const [element, card] of displayed) {
			if (card.effect !== effect || !sameVideo(wanted.get(element), card.video)) removePreview(element, card);
			else if (card.button && !element.contains(card.button)) element.append(card.button);
		}
		for (const [element, video] of wanted) {
			if (!displayed.has(element)) applyPreview(element, video, effect);
		}
		hoverMode = mode;
		hover.setMode(hoverMode);
		syncThumbnailCovers();
		updateRecovery();
		return displayed.size;
	}

	function cancelAutomaticBatch() {
		automaticRevision++;
		window.clearTimeout(automaticTimer);
		automaticTimer = undefined;
	}

	function restoreAutomaticPreview(discoveredShorts?: ReadonlySet<Element>) {
		if (automaticEnabled && automaticPreview && !activePreview && !automaticPause) {
			activePreview = automaticPreview;
			renderPreview(activePreview, discoveredShorts);
		}
	}

	function canScoreAutomatically() {
		return automaticEnabled && !!automaticOptions && !automaticPause && !automaticBatch && automaticBatches < PILOT_AUTOMATIC_BATCH_LIMIT
			&& !document.hidden && !!activeFeed && activeRoute === recommendationRouteKey(location);
	}

	function scheduleAutomatic() {
		if (!canScoreAutomatically() || automaticTimer !== undefined) return;
		const wait = Math.max(AUTOMATIC_BATCH_DELAY_MS, automaticRetryAt - Date.now());
		if (wait > 2_147_483_647) return;
		automaticTimer = window.setTimeout(runAutomaticBatch, wait);
	}

	function automaticFailure(): PilotAutomaticFailure | null {
		return automaticPause && automaticPause !== "preview"
			? { reason: automaticPause, canRetry: automaticBatches < PILOT_AUTOMATIC_BATCH_LIMIT } : null;
	}

	function setAutomaticPause(reason: typeof automaticPause) {
		if (automaticPause === reason) return;
		const previous = automaticFailure();
		automaticPause = reason;
		const failure = automaticFailure();
		if (previous || failure) void chrome.runtime.sendMessage({ type: PILOT_AUTO_FAILURE, failure }).catch(() => {});
	}

	function runAutomaticBatch() {
		automaticTimer = undefined;
		if (!canScoreAutomatically() || !activeFeed || activeFeed !== findFeed(location.pathname)) return;
		const titles = collectAutomaticTitles(activeFeed, automaticAttempted, revealed);
		if (!titles.length) return;
		automaticBatches++;
		const revision = automaticRevision;
		const isCurrentBatch = () => revision === automaticRevision && activeRoute === recommendationRouteKey(location)
			&& activeFeed === findFeed(location.pathname);
		const batchId = crypto.randomUUID();
		const batch = { id: batchId, isCurrent: isCurrentBatch, deferred: false };
		automaticBatch = batch;
		const fail = (reason: PilotAutomaticFailure["reason"]) => {
			for (const title of titles) automaticAttempted.delete(title);
			setAutomaticPause(reason);
		};
		void chrome.runtime.sendMessage({ type: PILOT_AUTO_SCORE, batchId, titles }).then((result: unknown) => {
			if (!isCurrentBatch()) return;
			if (batch.deferred) {
				automaticBatches--;
				return;
			}
			if (!result || typeof result !== "object" || !("rows" in result)) {
				fail(result && typeof result === "object" && "error" in result && result.error === "token" ? "token" : "unavailable");
				return;
			}
			const rows = readPilotPreviewRows(result.rows);
			const expected = new Set(titles);
			if (!rows || rows.some(({ title }) => !expected.has(title))) {
				fail("unavailable");
				return;
			}
			const cooldown = readPilotCooldown(result);
			const scored = rows.filter(({ score }) => score !== undefined);
			const noNewScores = !scored.length || ("cachedCount" in result && result.cachedCount === scored.length);
			const shouldPause = !cooldown && scored.length < titles.length && noNewScores;
			const attempted = cooldown || shouldPause ? scored.map(({ title }) => title) : titles;
			// Only remember titles handled by the current feed and consent state.
			for (const title of attempted) automaticAttempted.add(title);
			if (cooldown) {
				automaticRetryAt = cooldown.retryAt;
				if (!scored.length && "skippedForCooldown" in result && result.skippedForCooldown === true) automaticBatches--;
			}
			if (shouldPause) setAutomaticPause("unavailable");
			if (!scored.length || !automaticOptions) return;
			automaticPreview ??= { snapshot: { id: crypto.randomUUID(), cards: [] }, rows: [],
				options: automaticOptions, simulated: false, automatic: true };
			automaticPreview.rows = [...automaticPreview.rows, ...scored];
			activePreview = automaticPreview;
			renderPreview(automaticPreview);
		}).catch(() => {
			if (isCurrentBatch()) fail("unavailable");
		}).finally(() => {
			automaticBatch = undefined;
			scheduleAutomatic();
		});
	}

	function setAutomatic(enabled: boolean) {
		if (enabled === automaticEnabled) {
			if (enabled && automaticFailure()?.canRetry) {
				setAutomaticPause(undefined);
				restoreAutomaticPreview();
				scheduleAutomatic();
			}
			return;
		}
		cancelAutomaticBatch();
		automaticEnabled = enabled;
		if (!enabled && activePreview?.automatic) {
			activePreview = undefined;
			clearPreviews();
		}
		if (automaticPause !== "preview" || (enabled && !activePreview)) setAutomaticPause(undefined);
		synchronize(findFeed(location.pathname), recommendationRouteKey(location));
		restoreAutomaticPreview();
	}

	function setAutomaticOptions(options: PilotPreviewOptions) {
		const initializing = !automaticOptions;
		automaticOptions = options;
		if (automaticPreview) {
			automaticPreview.options = options;
			if (activePreview === automaticPreview) renderPreview(automaticPreview);
		}
		if (initializing) scheduleAutomatic();
	}

	chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
		if (sender.id !== chrome.runtime.id) return;
		const type = message && typeof message === "object" && "type" in message ? message.type : message;
		if (type === PILOT_AUTO_CHANGED && !sender.tab && message && typeof message === "object"
			&& "enabled" in message && typeof message.enabled === "boolean") {
			receivedAutomaticSetting = true;
			const supported = isRecommendationRoute(location.pathname);
			setAutomatic(message.enabled && supported);
			sendResponse(supported || !message.enabled);
			return;
		}
		if (type === PILOT_AUTO_CONFIRM && !sender.tab && message && typeof message === "object" && "batchId" in message) {
			if (!automaticEnabled || !automaticBatch || automaticBatch.id !== message.batchId || !automaticBatch.isCurrent()) {
				sendResponse(false);
				return;
			}
			automaticBatch.deferred = document.hidden;
			sendResponse(!automaticBatch.deferred);
			return;
		}
		if (sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		if (type === PILOT_AUTO_FAILURE) {
			synchronize(findFeed(location.pathname), recommendationRouteKey(location));
			sendResponse(automaticFailure());
			return;
		}
		if (!__YOUFILTER_PILOT__) return;
		if (type === PILOT_PAGE_COUNTS) {
			sendResponse(pageCounts() ?? null);
			return;
		}
		if (type !== PILOT_COLLECT && type !== PILOT_PREVIEW_CAPTURE && type !== PILOT_PREVIEW_STATE
			&& type !== PILOT_PREVIEW_CLEAR && type !== PILOT_PREVIEW_APPLY && type !== PILOT_PREVIEW_UPDATE) return;
		synchronize(findFeed(location.pathname), recommendationRouteKey(location));
		switch (type) {
			case PILOT_COLLECT:
				sendResponse(collectCards(activeFeed).map(({ video }) => video.title));
				return;
			case PILOT_PREVIEW_CAPTURE: {
				snapshot = { id: crypto.randomUUID(), cards: collectCards(activeFeed) };
				sendResponse({ id: snapshot.id, titles: snapshot.cards.map(({ video }) => video.title) });
				return;
			}
			case PILOT_PREVIEW_STATE:
				if (activePreview) {
					const { snapshot: source, options, rows, simulated, automatic } = activePreview;
					sendResponse({ id: source.id, rows, options, simulated, automatic, count: displayed.size } satisfies PilotPreviewState);
				} else {
					sendResponse(null);
				}
				return;
			case PILOT_PREVIEW_CLEAR:
				cancelAutomaticBatch();
				setAutomaticPause("preview");
				activePreview = undefined;
				clearPreviews();
				sendResponse(0);
				return;
			case PILOT_PREVIEW_APPLY: {
				if (!message || typeof message !== "object" || !("id" in message) || typeof message.id !== "string"
					|| !("options" in message) || !("rows" in message)) return;
				const source = message.id === snapshot?.id ? snapshot : lastAppliedSnapshot;
				if (!source || message.id !== source.id) return;
				const options = readPilotPreviewOptions(message.options);
				const rows = readPilotPreviewRows(message.rows);
				const capturedTitles = new Set(source.cards.map(({ video }) => video.title));
				if (!options || !rows?.length || rows.some(({ title }) => !capturedTitles.has(title))) return;
				const simulated = "simulated" in message && message.simulated === true;
				cancelAutomaticBatch();
				setAutomaticPause("preview");
				lastAppliedSnapshot = source;
				activePreview = { snapshot: source, rows, options, simulated };
				sendResponse(renderPreview(activePreview));
				return;
			}
			case PILOT_PREVIEW_UPDATE: {
				if (!activePreview || activePreview.automatic || !message || typeof message !== "object" || !("id" in message)
					|| message.id !== activePreview.snapshot.id || !("options" in message)) return;
				const options = readPilotPreviewOptions(message.options);
				if (!options) return;
				activePreview.options = options;
				sendResponse(renderPreview(activePreview));
			}
		}
	});
	window.addEventListener("scroll", scheduleAutomatic, { passive: true, capture: true });
	window.addEventListener("resize", scheduleAutomatic);
	document.addEventListener("visibilitychange", scheduleAutomatic);
	observePilotAutomaticOptions(setAutomaticOptions);
	void chrome.runtime.sendMessage({ type: PILOT_AUTO_STATE }).then((enabled: unknown) => {
		if (!receivedAutomaticSetting && enabled === true) setAutomatic(true);
	}).catch(() => {});
	return {
		synchronize(feed: Element | undefined, route: string, discoveredShorts?: ReadonlySet<Element>) {
			if (__YOUFILTER_PILOT__) loadedCardCount = undefined;
			synchronize(feed, route, discoveredShorts);
		},
	};
}
