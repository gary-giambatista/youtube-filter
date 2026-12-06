const THUMBNAILS = "yt-thumbnail-view-model, ytd-thumbnail, #thumbnail, .ytLockupViewModelContentImage";
const STICKY_HEADERS = "ytd-masthead, #masthead-container, #chips-wrapper";

function visibleThumbnail(card: Element) {
	if (!card.isConnected) return;
	for (const thumbnail of card.querySelectorAll<HTMLElement>(THUMBNAILS)) {
		const rect = thumbnail.getBoundingClientRect();
		if (rect.width > 0 && rect.height > 0) return { thumbnail, rect };
	}
}

export function initializePilotThumbnailBlur() {
	const cards = new Set<Element>();
	const covers = new Map<Element, HTMLDivElement>();
	let frame: number | undefined;
	const resize = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : undefined;

	function clearCover(card: Element) {
		covers.get(card)?.remove();
		covers.delete(card);
	}

	function update() {
		frame = undefined;
		if (!cards.size) return;
		const headers = [...document.querySelectorAll(STICKY_HEADERS)]
			.map((element) => element.getBoundingClientRect()).sort((a, b) => a.top - b.top);
		for (const card of cards) {
			const visible = visibleThumbnail(card);
			if (!visible) {
				clearCover(card);
				continue;
			}
			const { thumbnail, rect } = visible;
			const left = Math.max(0, rect.left);
			const right = Math.min(window.innerWidth, rect.right);
			let top = Math.max(0, rect.top);
			const bottom = Math.min(window.innerHeight, rect.bottom);
			for (const header of headers) {
				if (header.bottom > top && header.top <= top && header.left < right && header.right > left) top = header.bottom;
			}
			if (right <= left || bottom <= top) {
				clearCover(card);
				continue;
			}

			const existing = covers.get(card);
			const cover = existing ?? document.createElement("div");
			const radius = getComputedStyle(thumbnail).borderRadius || "0px";
			let style = `left:${left}px;top:${top}px;width:${right - left}px;height:${bottom - top}px;border-radius:${radius}`;
			const button = card.querySelector(".yt-pilot-preview-show")?.getBoundingClientRect();
			if (button && button.width > 0 && button.height > 0) {
				const x1 = Math.max(button.left, left) - left;
				const y1 = Math.max(button.top, top) - top;
				const x2 = Math.min(button.right, right) - left;
				const y2 = Math.min(button.bottom, bottom) - top;
				if (x2 > x1 && y2 > y1) {
					// Keep the reveal button sharp if the card places it over the thumbnail.
					style += `;clip-path:polygon(evenodd, 0 0, 100% 0, 100% 100%, 0 100%, 0 0, ${x1}px ${y1}px, ${x1}px ${y2}px, ${x2}px ${y2}px, ${x2}px ${y1}px, ${x1}px ${y1}px)`;
				}
			}
			if (cover.getAttribute("style") !== style) cover.setAttribute("style", style);
			if (existing?.isConnected) continue;
			cover.className = "yt-pilot-thumbnail-blur";
			cover.setAttribute("aria-hidden", "true");
			if (typeof cover.showPopover === "function") cover.setAttribute("popover", "manual");
			document.body.append(cover);
			if (cover.hasAttribute("popover")) cover.showPopover();
			covers.set(card, cover);
		}
	}

	function schedule() {
		if (frame === undefined && cards.size) frame = requestAnimationFrame(update);
	}

	document.addEventListener("scroll", schedule, { capture: true, passive: true });
	window.addEventListener("resize", schedule, { passive: true });

	return (next: Iterable<Element>) => {
		const wanted = new Set(next);
		for (const card of cards) {
			if (wanted.has(card)) continue;
			cards.delete(card);
			resize?.unobserve(card);
			clearCover(card);
		}
		for (const card of wanted) {
			if (cards.has(card)) continue;
			cards.add(card);
			resize?.observe(card);
		}
		schedule();
	};
}
