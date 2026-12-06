import type { PilotHoverMode } from "../shared/pilot";
import { CARDS, WATCH_LINKS, type Video } from "./youtube";

const PLAYERS = "ytd-video-preview, video-preview-container, #video-preview, #inline-preview-player, #inline-player, .ytp-inline-preview-mode";
const MAIN_PLAYERS = "#player-container-inner, #primary-inner #player, ytd-miniplayer, ytd-shorts";
const MARKS = {
	blur: "yt-pilot-hover-blur",
	clear: "yt-pilot-hover-clear",
	path: "yt-pilot-hover-clear-path",
};

function videoId(player: Element) {
	const id = player.getAttribute("video-id") || player.getAttribute("data-video-id");
	if (id) return id;
	const link = player.querySelector<HTMLAnchorElement>(WATCH_LINKS);
	if (link && URL.canParse(link.href)) return new URL(link.href).searchParams.get("v");
}

function overlapsCard(player: DOMRect, card: DOMRect) {
	const smallerArea = Math.min(player.width * player.height, card.width * card.height);
	if (!smallerArea) return false;
	const width = Math.max(0, Math.min(player.right, card.right) - Math.max(player.left, card.left));
	const height = Math.max(0, Math.min(player.bottom, card.bottom) - Math.max(player.top, card.top));
	return width * height >= smallerArea * 0.5;
}

function containsPreviewPlayer(node: Node) {
	return node instanceof Element && (node.matches(PLAYERS) || node.querySelector(PLAYERS) !== null);
}

export function initializePilotHoverPreview(blurredVideo: (card: Element) => Video | undefined) {
	let hovered: Element | undefined;
	let mode: PilotHoverMode = "blur";
	let marks = new Map<Element, string>();
	let observing = false;
	let frame: number | undefined;

	function markPlayers(next: Map<Element, string>) {
		for (const [element, mark] of marks) {
			if (next.get(element) !== mark) element.classList.remove(mark);
		}
		for (const [element, mark] of next) {
			if (marks.get(element) !== mark || !element.classList.contains(mark)) element.classList.add(mark);
		}
		marks = next;
	}

	function refresh() {
		const card = hovered ?? document.querySelector(".yt-pilot-preview-blur:hover");
		const video = card && blurredVideo(card);
		const next = new Map<Element, string>();
		if (!card || !video) {
			observer.disconnect();
			observing = false;
			markPlayers(next);
			return;
		}
		if (!observing) {
			observer.observe(document.documentElement, {
				childList: true, subtree: true, attributes: true,
				attributeFilter: ["hidden", "style", "class", "href", "video-id", "data-video-id"],
			});
			observing = true;
		}

		if (mode === "show") {
			const inline = card.querySelectorAll(`${PLAYERS}, video`);
			for (const player of inline) {
				const outer = player.parentElement?.closest(PLAYERS);
				if (outer && next.has(outer)) continue;
				const { width, height } = player.getBoundingClientRect();
				if (!width || !height || player.closest("[hidden]")) continue;
				next.set(player, MARKS.clear);
				for (let parent = player.parentElement; parent && parent !== card; parent = parent.parentElement) {
					next.set(parent, MARKS.path);
				}
			}
		} else {
			const cardRect = card.getBoundingClientRect();
			for (const player of document.querySelectorAll(PLAYERS)) {
				if (player.closest(`${CARDS}, ${MAIN_PLAYERS}`) || player.closest("[hidden]")) continue;
				const outer = player.parentElement?.closest(PLAYERS);
				if (outer && next.has(outer)) continue;
				const id = videoId(player);
				const rect = player.getBoundingClientRect();
				if (rect.width && rect.height && (id ? id === video.id : overlapsCard(rect, cardRect))) next.set(player, MARKS.blur);
			}
		}
		markPlayers(next);
	}

	function affectsPreview({ type, target, addedNodes, removedNodes }: MutationRecord) {
		if (target instanceof Element) {
			if (hovered?.contains(target) || marks.has(target) || target.closest(PLAYERS)) return true;
			if (type === "attributes") return target.contains(hovered ?? null) || containsPreviewPlayer(target);
		}
		return [...addedNodes, ...removedNodes].some((node) => node.contains(hovered ?? null) || containsPreviewPlayer(node));
	}

	const observer = new MutationObserver((records) => {
		if (frame !== undefined || !records.some(affectsPreview)) return;
		frame = requestAnimationFrame(() => {
			frame = undefined;
			refresh();
		});
	});

	document.addEventListener("pointerover", (event) => {
		if (!(event.target instanceof Element)) return;
		const card = event.target.closest(CARDS);
		if (card) hovered = card;
		else if (!event.target.closest(PLAYERS)) hovered = undefined;
		refresh();
	}, true);

	return {
		refresh,
		setMode(value: PilotHoverMode) {
			mode = value;
			refresh();
		},
	};
}
