import { PILOT_AUTOMATIC_BATCH_LIMIT, PILOT_AUTO_CHANGED, PILOT_AUTO_SCORE, PILOT_AUTO_STATE, PILOT_AUTO_STRENGTH_KEY,
	PILOT_BATCH_SIZE, PILOT_COLLECT, PILOT_PREVIEW_APPLY, PILOT_PREVIEW_CAPTURE,
	PILOT_PREVIEW_CLEAR, PILOT_PREVIEW_STATE, PILOT_PREVIEW_UPDATE, readPilotPreviewOptions, readPilotPreviewRows,
	type PilotHoverMode, type PilotPreviewEffect, type PilotPreviewState } from "../shared/pilot";
import { matchesNegativity, NEGATIVITY_MATCH_STRENGTHS, readNegativityStrength, type NegativityStrength } from "../shared/negativity";
import { initializePilotHoverPreview } from "./pilotHoverPreview";
import { initializePilotThumbnailBlur } from "./pilotThumbnailBlur";
import { extractVideo, feedVideos, findFeed, findShorts, isRecommendationRoute, WATCH_LINKS, type Video } from "./youtube";

type Snapshot = { id: string; cards: { element: Element; video: Video }[] };
type PreviewCard = { video: Video; effect: PilotPreviewEffect; button?: HTMLButtonElement };
type ActivePreview = Omit<PilotPreviewState, "id" | "count"> & { snapshot: Snapshot };
const blurClass = "yt-pilot-preview-blur";
const hideClass = "yt-pilot-preview-hide";
const AUTOMATIC_LOOKAHEAD_PX = 300;
const AUTOMATIC_BATCH_DELAY_MS = 125;

function* availableCards(feed: Element | undefined) {
	if (!feed) return;
	const shorts = findShorts(feed);
	for (const card of feedVideos(feed)) {
		if (!shorts.has(card.element)) yield card;
	}
}

function collectCards(feed: Element | undefined) {
	const near = new Map<string, Snapshot["cards"][number]>();
	const above = new Map<string, Snapshot["cards"][number]>();
	for (const card of availableCards(feed)) {
		const group = card.element.getBoundingClientRect().bottom < 0 ? above : near;
		if (group.size < PILOT_BATCH_SIZE && !group.has(card.video.title)) group.set(card.video.title, card);
		if (near.size >= PILOT_BATCH_SIZE) break;
	}
	for (const [title, card] of above) {
		if (!near.has(title)) near.set(title, card);
	}
	return [...near.values()].slice(0, PILOT_BATCH_SIZE);
}

function collectAutomaticTitles(feed: Element, attempted: ReadonlySet<string>, revealed: ReadonlySet<string>) {
	const visible = new Set<string>();
	const nearby = new Set<string>();
	for (const { element, video } of availableCards(feed)) {
		if (attempted.has(video.title) || revealed.has(video.id)) continue;
		const { top, bottom, width, height } = element.getBoundingClientRect();
		if (width <= 0 || height <= 0 || bottom < 0 || top > window.innerHeight + AUTOMATIC_LOOKAHEAD_PX) continue;
		if (top <= window.innerHeight) {
			visible.add(video.title);
			if (visible.size === PILOT_BATCH_SIZE) break;
		} else if (nearby.size < PILOT_BATCH_SIZE) {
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
	let snapshot: Snapshot | undefined;
	let lastAppliedSnapshot: Snapshot | undefined;
	let activePreview: ActivePreview | undefined;
	let automaticEnabled = false;
	let automaticSuspended = false;
	let automaticTimer: number | undefined;
	let automaticInFlight = false;
	let automaticBatches = 0;
	let automaticRetryAt = 0;
	let automaticPreview: ActivePreview | undefined;
	let automaticStrength: NegativityStrength | undefined;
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
				synchronize(findFeed(location.pathname), location.pathname + location.search);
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

	function synchronize(feed: Element | undefined, route: string) {
		if (feed !== activeFeed || route !== activeRoute) {
			if (route !== activeRoute) {
				revealed.clear();
				automaticAttempted.clear();
				automaticBatches = 0;
				automaticRetryAt = 0;
				automaticSuspended = false;
				automaticPreview = undefined;
			}
			cancelAutomaticBatch();
			activeFeed = feed;
			activeRoute = route;
			snapshot = undefined;
			lastAppliedSnapshot = undefined;
			activePreview = undefined;
			clearPreviews();
			restoreAutomaticPreview();
			scheduleAutomatic();
			return;
		}
		if (activePreview?.automatic) {
			renderPreview(activePreview);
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
			synchronize(findFeed(location.pathname), location.pathname + location.search);
			if (displayed.get(element) !== card) return;
			reveal(element, card);
			element.querySelector<HTMLAnchorElement>(WATCH_LINKS)?.focus({ preventScroll: true });
		});
		card.button = button;
		element.append(button);
	}

	function renderPreview(preview: ActivePreview) {
		const { effect, hover: mode, strength } = preview.options;
		const threshold = NEGATIVITY_MATCH_STRENGTHS[strength];
		const flagged = new Set(preview.rows.filter(({ score }) =>
			matchesNegativity(score?.negativity, score?.context, threshold)).map(({ title }) => title));
		const wanted = new Map<Element, Video>();
		if (flagged.size) {
			const candidates = preview.automatic ? availableCards(activeFeed) : preview.snapshot.cards;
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

	function restoreAutomaticPreview() {
		if (automaticEnabled && automaticPreview && !activePreview && !automaticSuspended) {
			activePreview = automaticPreview;
			renderPreview(activePreview);
		}
	}

	function canScoreAutomatically() {
		return automaticEnabled && automaticStrength !== undefined && !automaticSuspended && !automaticInFlight && automaticBatches < PILOT_AUTOMATIC_BATCH_LIMIT
			&& !!activeFeed && activeRoute === location.pathname + location.search;
	}

	function scheduleAutomatic() {
		if (!canScoreAutomatically() || automaticTimer !== undefined) return;
		const wait = Math.max(AUTOMATIC_BATCH_DELAY_MS, automaticRetryAt - Date.now());
		if (wait > 2_147_483_647) return;
		automaticTimer = window.setTimeout(runAutomaticBatch, wait);
	}

	function runAutomaticBatch() {
		automaticTimer = undefined;
		if (!canScoreAutomatically() || !activeFeed || activeFeed !== findFeed(location.pathname)) return;
		const titles = collectAutomaticTitles(activeFeed, automaticAttempted, revealed);
		if (!titles.length) return;
		for (const title of titles) automaticAttempted.add(title);
		automaticBatches++;
		automaticInFlight = true;
		const revision = automaticRevision;
		void chrome.runtime.sendMessage({ type: PILOT_AUTO_SCORE, titles }).then((result: unknown) => {
			if (revision !== automaticRevision || activeRoute !== location.pathname + location.search
				|| activeFeed !== findFeed(location.pathname)) return;
			if (!result || typeof result !== "object" || !("rows" in result)) {
				automaticSuspended = true;
				return;
			}
			const rows = readPilotPreviewRows(result.rows);
			const expected = new Set(titles);
			if (!rows || rows.some(({ title }) => !expected.has(title))) return;
			if ("retryAt" in result && typeof result.retryAt === "number" && Number.isSafeInteger(result.retryAt)) {
				automaticRetryAt = result.retryAt;
				for (const { title, score } of rows) {
					if (!score) automaticAttempted.delete(title);
				}
			}
			const scored = rows.filter(({ score }) => score !== undefined);
			if (!scored.length) return;
			automaticPreview ??= { snapshot: { id: crypto.randomUUID(), cards: [] }, rows: [],
				options: { strength: readNegativityStrength(automaticStrength), effect: "blur", hover: "blur" }, simulated: false, automatic: true };
			automaticPreview.rows = [...automaticPreview.rows, ...scored];
			activePreview = automaticPreview;
			renderPreview(automaticPreview);
		}).catch(() => {
			if (revision === automaticRevision) automaticSuspended = true;
		}).finally(() => {
			automaticInFlight = false;
			scheduleAutomatic();
		});
	}

	function setAutomatic(enabled: boolean) {
		if (enabled === automaticEnabled) return;
		cancelAutomaticBatch();
		automaticEnabled = enabled;
		if (!enabled && activePreview?.automatic) {
			activePreview = undefined;
			clearPreviews();
		}
		if (enabled && !activePreview) {
			automaticSuspended = false;
		}
		synchronize(findFeed(location.pathname), location.pathname + location.search);
		restoreAutomaticPreview();
	}

	function setAutomaticStrength(value: unknown) {
		const strength = readNegativityStrength(value);
		if (automaticStrength === strength) return;
		const initializing = automaticStrength === undefined;
		automaticStrength = strength;
		if (automaticPreview) {
			automaticPreview.options.strength = strength;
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
		if (sender.url !== chrome.runtime.getURL("src/popup/popup.html")) return;
		if (type !== PILOT_COLLECT && type !== PILOT_PREVIEW_CAPTURE && type !== PILOT_PREVIEW_STATE
			&& type !== PILOT_PREVIEW_CLEAR && type !== PILOT_PREVIEW_APPLY && type !== PILOT_PREVIEW_UPDATE) return;
		synchronize(findFeed(location.pathname), location.pathname + location.search);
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
				automaticSuspended = true;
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
				automaticSuspended = true;
				lastAppliedSnapshot = source;
				activePreview = { snapshot: source, rows, options, simulated };
				sendResponse(renderPreview(activePreview));
				return;
			}
			case PILOT_PREVIEW_UPDATE: {
				if (!activePreview || !message || typeof message !== "object" || !("id" in message)
					|| message.id !== activePreview.snapshot.id || !("options" in message)) return;
				const options = readPilotPreviewOptions(message.options);
				if (!options) return;
				if (activePreview.automatic) options.strength = readNegativityStrength(automaticStrength);
				activePreview.options = options;
				sendResponse(renderPreview(activePreview));
			}
		}
	});
	window.addEventListener("scroll", scheduleAutomatic, { passive: true, capture: true });
	chrome.storage.onChanged.addListener((changes, area) => {
		if (area === "local" && PILOT_AUTO_STRENGTH_KEY in changes) setAutomaticStrength(changes[PILOT_AUTO_STRENGTH_KEY].newValue);
	});
	void chrome.storage.local.get(PILOT_AUTO_STRENGTH_KEY).catch((): Record<string, unknown> => ({})).then((stored) => {
		if (automaticStrength === undefined) setAutomaticStrength(stored[PILOT_AUTO_STRENGTH_KEY]);
	});
	void chrome.runtime.sendMessage({ type: PILOT_AUTO_STATE }).then((enabled: unknown) => {
		if (!receivedAutomaticSetting && enabled === true) setAutomatic(true);
	}).catch(() => {});
	return { synchronize };
}
