import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, webcrypto } from "node:crypto";
import { cp, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { readHoldoutExamples } from "../eval/jev.ts";
import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "../src/shared/jev.ts";
import { JEV_NORMAL_WATCH_RUBRIC } from "../src/shared/normalWatch.ts";
import { hostedScoringOrigin, LOCAL_PILOT_ORIGIN, PILOT_AUTO_SCORE, PILOT_AUTO_STRENGTH_KEY, PILOT_COLLECT, PILOT_COOLDOWN_KEY, PILOT_HOVER_MODE_KEY, PILOT_PAGE_COUNTS,
	PILOT_PREVIEW_STATE, PILOT_SCORE, PILOT_SCORE_PATH, PILOT_TOKEN_KEY, PUBLIC_SCORE_PATH } from "../src/shared/pilot.ts";
import { PILOT_METRICS_KEY } from "../src/shared/pilotMetrics.ts";
import { createWorker } from "../worker/index.ts";

const root = new URL("../", import.meta.url);
const PILOT_SCORE_URL = LOCAL_PILOT_ORIGIN + PILOT_SCORE_PATH;

async function readBuild(dir) {
	const read = (path) => readFile(join(dir, path), "utf8");
	const manifest = JSON.parse(await read("manifest.json"));
	const popupHtml = await read(manifest.action.default_popup);
	const popupPath = popupHtml.match(/<script\b[^>]*\bsrc="\/([^"]+)"/)?.[1];
	assert.ok(popupPath);
	const [popupScript, contentScript, backgroundScript] = await Promise.all([
		read(popupPath),
		read(manifest.content_scripts.find(({ js }) => js).js[0]),
		read(manifest.background.service_worker),
	]);
	return { manifest, popupHtml, popupScript, contentScript, backgroundScript };
}

const localBuild = await readBuild(fileURLToPath(new URL("dist-pilot/", root)));
const { manifest } = localBuild;

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const getURL = (path) => `chrome-extension://${extensionId}/${path}`;
const popupSender = { id: extensionId, url: getURL(manifest.action.default_popup) };

function createMessagePort() {
	const listeners = [];
	return {
		onMessage: { addListener: (listener) => listeners.push(listener) },
		async send(message, sender) {
			for (const listener of listeners) {
				const result = await new Promise((resolve) => {
					if (listener(structuredClone(message), sender, resolve) !== true) resolve(undefined);
				});
				if (result !== undefined) return structuredClone(result);
			}
		},
	};
}

function setup(t, workerFetch, titleCount, route = "/", build = localBuild) {
	const { popupHtml, popupScript, contentScript, backgroundScript } = build;
	const watch = route.startsWith("/watch?");
	const cards = Array.from({ length: titleCount }, (_, index) => {
		const link = `<a href="/watch?v=${String(index).padStart(11, "0")}">Pilot title ${index}</a>`;
		return watch ? `<yt-lockup-view-model><h3>${link}</h3></yt-lockup-view-model>`
			: `<ytd-rich-item-renderer><h3>${link}</h3></ytd-rich-item-renderer>`;
	}).join("");
	const markup = watch ? `<ytd-watch-flexy><div id="related">${cards}</div></ytd-watch-flexy>`
		: `<ytd-browse page-subtype="home"><ytd-rich-grid-renderer>${cards}</ytd-rich-grid-renderer></ytd-browse>`;
	const url = `https://www.youtube.com${route}`;
	const page = new JSDOM(markup, {
		url,
		pretendToBeVisual: true,
		runScripts: "outside-only",
	});
	const popupWindows = [];
	const observers = [];
	page.window.MutationObserver = class extends page.window.MutationObserver {
		constructor(callback) {
			super(callback);
			observers.push(this);
		}
	};
	t.after(() => {
		for (const observer of observers) observer.disconnect();
		page.window.close();
		for (const popup of popupWindows) popup.close();
	});
	const localValues = {};
	const changeListeners = [];
	const writeStorage = (stored, values, area) => {
		const changes = Object.fromEntries(Object.entries(values).map(([key, newValue]) => [key, { oldValue: stored[key], newValue }]));
		Object.assign(stored, structuredClone(values));
		for (const listener of changeListeners) listener(structuredClone(changes), area);
	};
	const storage = {
		local: {
			get: async () => structuredClone(localValues),
			set: async (values) => writeStorage(localValues, values, "local"),
			remove: async (key) => { delete localValues[key]; },
		},
		onChanged: { addListener: (listener) => changeListeners.push(listener) },
	};
	const sessionValues = {};
	const session = {
		get: async () => structuredClone(sessionValues),
		set: async (values) => writeStorage(sessionValues, values, "session"),
		remove: async (key) => { delete sessionValues[key]; },
	};
	const contentPort = createMessagePort();
	const popupPort = createMessagePort();
	let backgroundPort;
	let clockOffset = 0;
	function restartBackground() {
		backgroundPort = createMessagePort();
		runInNewContext(backgroundScript, {
			chrome: {
				runtime: { id: extensionId, getURL, onMessage: backgroundPort.onMessage },
				storage: { ...storage, session },
				tabs: {
					onRemoved: { addListener: () => {} },
					sendMessage: (id, message) => {
						assert.equal(id, 1);
						return contentPort.send(message, { id: extensionId });
					},
				},
			},
			fetch: workerFetch,
			AbortSignal,
			URL,
			performance,
			TextEncoder,
			crypto: webcrypto,
			Date: class extends Date { static now() { return Date.now() + clockOffset; } },
		});
	}
	restartBackground();
	page.window.chrome = {
		runtime: {
			id: extensionId, getURL, onMessage: contentPort.onMessage,
			async sendMessage(message) {
				const sender = { id: extensionId, url: page.window.location.href, tab: { id: 1 }, frameId: 0 };
				await popupPort.send(message, sender);
				return backgroundPort.send(message, sender);
			},
		},
		storage,
	};
	function openPopup() {
		const { window } = new JSDOM(popupHtml, { runScripts: "outside-only" });
		popupWindows.push(window);
		window.TextEncoder = TextEncoder;
		window.Blob = Blob;
		Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
		window.chrome = {
			runtime: { id: extensionId, onMessage: popupPort.onMessage, sendMessage: (message) => backgroundPort.send(message, popupSender) },
			storage: { ...storage, session },
			tabs: {
				query: async () => [{ id: 1 }],
				sendMessage: (id, message) => {
					assert.equal(id, 1);
					return contentPort.send(message, popupSender);
				},
			},
		};
		window.eval(popupScript);
		return window.document;
	}
	page.window.eval(contentScript);
	return { page: page.window, popup: openPopup(), openPopup, contentPort, backgroundPort, session, local: storage.local, restartBackground,
		restartBrowser: () => { for (const key of Object.keys(sessionValues)) delete sessionValues[key]; restartBackground(); },
		advanceClock: (ms) => { clockOffset += ms; } };
}

async function waitFor(predicate) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await delay(25);
	}
	assert.ok(predicate(), "Expected the pilot popup to update");
}

async function score(popup, token) {
	const button = popup.querySelector("#pilot-score-submit");
	popup.querySelector("#pilot-tools").open = true;
	await waitFor(() => !button.disabled);
	popup.querySelector("#pilot-token").value = token;
	button.click();
	await waitFor(() => !button.disabled);
}

test("the pilot presents automatic filtering first and keeps developer tools collapsed", async (t) => {
	const { popup } = setup(t, () => assert.fail("Opening the popup must not score titles"), 2);
	const automatic = popup.querySelector("#pilot-auto");
	const tools = popup.querySelector("#pilot-tools");
	const access = popup.querySelector("#pilot-access");
	const manual = popup.querySelector("#pilot-score-submit");
	await waitFor(() => !manual.disabled);
	const [automaticPanel, shortsPanel, , developerTools] = popup.querySelector("main").children;
	assert.ok(automaticPanel.contains(automatic));
	assert.equal(shortsPanel.id, "shorts-filter");
	assert.equal(developerTools, tools);
	assert.equal(automatic.open, true);
	assert.equal(popup.querySelector("#pilot-auto-indicator").textContent, "Off");
	assert.equal(popup.querySelector("#pilot-sharing").open, true);
	assert.equal(popup.querySelector("#pilot-settings").open, false);
	assert.equal(popup.querySelector("#pilot-settings").contains(popup.querySelector("#pilot-auto-strength")), true);
	assert.equal(tools.open, false);
	assert.equal(access.open, false);
	for (const id of ["pilot-score-submit", "pilot-simulate", "pilot-metrics", "pilot-review"]) {
		assert.equal(tools.contains(popup.getElementById(id)), true);
	}
	tools.open = true;
	automatic.open = access.open = false;
	manual.click();
	assert.equal(automatic.open, true);
	assert.equal(access.open, true);
	assert.equal(popup.activeElement?.id, "pilot-token");
});

test("the pilot scores at most 16 titles after an explicit click and keeps the cards visible", async (t) => {
	assert.deepEqual(manifest.host_permissions, ["http://127.0.0.1/*"]);
	assert.match(manifest.name, /scoring pilot/);
	const token = "test-pilot-token";
	let calls = 0;
	const worker = createWorker(async (_url, init) => {
		const { state, questions } = JSON.parse(init.body);
		assert.equal(Object.keys(questions).length, 32);
		assert.equal(Object.keys(state.titles).length, 16);
		const answers = Object.fromEntries(Object.keys(questions).reverse().filter((key) => key !== "t16_context")
			.map((key) => [key, { type: "noul", noul: key.endsWith("_context") ? 0.21 : 0.96 }]));
		return Response.json({ model: JEV_MODEL, answers });
	});
	const { page, popup, contentPort, backgroundPort, session } = setup(t, (url, init) => {
		calls++;
		assert.equal(url, PILOT_SCORE_URL);
		assert.equal(init.redirect, "error");
		assert.equal(init.credentials, "omit");
		return worker.fetch(new Request(url, init), { TYPESAFE_API_KEY: "fake-provider-key", YOUFILTER_PILOT_TOKEN: token });
	}, 18);
	await waitFor(() => !popup.querySelector("#pilot").hidden);
	assert.equal(popup.querySelector("#negativity-filter"), null);
	assert.equal(calls, 0);
	const webSender = { id: extensionId, url: "https://www.youtube.com/" };
	assert.equal(await contentPort.send(PILOT_COLLECT, webSender), undefined);
	assert.equal(await backgroundPort.send({ type: PILOT_SCORE, titles: ["Untrusted"], token }, webSender), undefined);
	await score(popup, token);
	assert.equal(calls, 1);
	assert.equal((await session.get())[PILOT_TOKEN_KEY], token);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 15 of 16 recommendations.");
	const rows = popup.querySelectorAll("#pilot-results li");
	assert.equal(rows.length, 16);
	assert.match(rows[0].textContent, /Pilot title 0.*Negativity 96%.*Ordinary context 21%/);
	assert.match(rows[15].textContent, /Pilot title 15.*Score unavailable/);
	assert.equal(page.document.querySelectorAll('[class*="yt-neg-filter-on"]').length, 0);
	await score(popup, "invalid-token");
	assert.equal(popup.querySelector("#pilot-status").textContent, "The local Worker rejected this pilot token.");
	assert.equal(popup.querySelectorAll("#pilot-results li").length, 0);
});

test("manual scoring prioritizes visible recommendations and captures their card for preview", async (t) => {
	const requests = [];
	const { page, popup, contentPort } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 22);
	const cards = page.document.querySelectorAll("ytd-rich-item-renderer");
	cards.forEach((card, index) => {
		const top = index < 16 ? page.innerHeight + 900 : index < 18 ? page.innerHeight + 100 : index < 20 ? 60 : -400;
		placeCard(page, card, top);
	});
	placeCard(page, cards[0], 60, page.innerWidth);
	placeCard(page, cards[1], 60, -240);
	placeCard(page, cards[18], 60, page.innerWidth - 40);
	cards[0].querySelector("a").textContent = "Pilot title 18";
	const expected = ["Pilot title 18", "Pilot title 19", "Pilot title 16", "Pilot title 17",
		...Array.from({ length: 12 }, (_, index) => `Pilot title ${index + 1}`)];
	assert.deepEqual(await contentPort.send({ type: PILOT_COLLECT }, popupSender), expected);
	await score(popup, "manual-viewport-fixture-token");
	assert.deepEqual(requests, [expected]);
	popup.querySelector("#pilot-preview-apply").click();
	await waitFor(() => cards[18].classList.contains("yt-pilot-preview-blur"));
	assert.equal(cards[0].classList.contains("yt-pilot-preview-blur"), false);
});

test("the pilot skips unsupported YouTube pages without making a request", async (t) => {
	const { popup } = setup(t, () => assert.fail("Unsupported pages must never send titles"), 2, "/results?search_query=example");
	await score(popup, "test-pilot-token");
	assert.match(popup.querySelector("#pilot-status").textContent, /No recommendations found/);
});

function automaticTestResponse(items) {
	return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC,
		results: items.slice(0, 2).map(({ id }, index) => ({ id, status: "ok", negativeProbability: 0.95,
			contextProbability: index === 0 ? 0.20 : 0.85 })) });
}

function placeCard(page, card, top = 60, left = 32) {
	card.getBoundingClientRect = () => new page.DOMRect(left, top, 240, 135);
}

test("the developer tools page counts follow loaded cards, automatic scores, and reveals", async (t) => {
	const requests = [];
	const { page, popup, openPopup } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 1);
	const grid = page.document.querySelector("ytd-rich-grid-renderer");
	const first = grid.firstElementChild;
	placeCard(page, first);
	grid.insertAdjacentHTML("beforeend", '<ytd-reel-shelf-renderer><a href="/shorts/clip">Shorts shelf</a></ytd-reel-shelf-renderer>');
	const readCounts = (document) => ["loaded", "filtered", "automatic-score", "automatic-batch"]
		.map((name) => document.querySelector(`#pilot-${name}-count`).textContent);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	assert.deepEqual(readCounts(popup), ["", "", "", ""]);
	popup.querySelector("#pilot-tools").open = true;
	await waitFor(() => readCounts(popup)[0] === "1");
	assert.deepEqual(readCounts(popup), ["1", "0", "0", "0 of 4"]);
	assert.deepEqual(requests, []);

	popup.querySelector("#pilot-token").value = "page-counts-test-token";
	toggle.click();
	await waitFor(() => readCounts(popup)[1] === "1");
	assert.deepEqual(readCounts(popup), ["1", "1", "1", "1 of 4"]);
	const later = page.document.createElement("ytd-rich-item-renderer");
	later.innerHTML = '<h3><a href="/watch?v=123456789ab">Later recommendation</a></h3>';
	placeCard(page, later, page.innerHeight + 900);
	grid.append(later);
	await waitFor(() => readCounts(popup)[0] === "2");
	assert.deepEqual(readCounts(popup), ["2", "1", "1", "1 of 4"]);

	placeCard(page, later);
	page.dispatchEvent(new page.Event("scroll"));
	await waitFor(() => readCounts(popup)[2] === "2");
	assert.deepEqual(readCounts(popup), ["2", "2", "2", "2 of 4"]);
	first.querySelector("button").click();
	await waitFor(() => readCounts(popup)[1] === "1");
	assert.deepEqual(readCounts(popup), ["2", "1", "2", "2 of 4"]);
	assert.deepEqual(requests, [["Pilot title 0"], ["Later recommendation"]]);

	const reopened = openPopup();
	await waitFor(() => !reopened.querySelector("#pilot-auto-toggle").disabled);
	reopened.querySelector("#pilot-tools").open = true;
	await waitFor(() => readCounts(reopened)[0] === "2");
	assert.deepEqual(readCounts(reopened), ["2", "1", "2", "2 of 4"]);
	page.history.pushState(null, "", "/results?search_query=fixture");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => reopened.querySelector("#pilot-page-counts-values").hidden);
	assert.match(reopened.querySelector("#pilot-page-counts-status").textContent, /YouTube Home or watch page/);
});

test("automatic scoring opts in per tab, handles navigation, and uses the reveal controls", async (t) => {
	const requests = [];
	const { page, popup, openPopup, session, backgroundPort } = setup(t, async (_url, init) => {
		assert.equal(init.headers.Authorization, "Bearer automatic-test-token");
		const { items } = JSON.parse(init.body);
		requests.push(items);
		return automaticTestResponse(items);
	}, 18);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach((card, index) => {
		placeCard(page, card, index < 16 ? 60 : page.innerHeight + 500);
	});
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	assert.equal(toggle.textContent, "Allow title sharing and enable");
	assert.equal(toggle.getAttribute("aria-describedby"), "pilot-auto-disclosure pilot-auto-scope");
	assert.match(popup.querySelector("#pilot-auto-disclosure").textContent, /64 recommendation titles.*local YouFilter scoring server and TypeSafe/);
	popup.querySelector("#pilot-auto").open = true;
	assert.equal(requests.length, 0);
	assert.equal(await backgroundPort.send({ type: PILOT_AUTO_SCORE, batchId: "fixture", titles: ["No consent"] }, {
		id: extensionId, url: page.location.href, tab: { id: 1 }, frameId: 0,
	}), null);
	popup.querySelector("#pilot-token").value = "automatic-test-token";
	toggle.click();
	await waitFor(() => toggle.textContent === "Disable in this tab");
	assert.equal(popup.querySelector("#pilot-auto-indicator").textContent, "On in this tab");
	assert.equal(popup.querySelector("#pilot-sharing").open, false);
	assert.equal(toggle.hasAttribute("aria-describedby"), false);
	const blurred = () => [...page.document.querySelectorAll(".yt-pilot-preview-blur")];
	await waitFor(() => blurred().length === 1);
	assert.equal(requests.length, 1);
	assert.equal(requests[0].length, 16);
	assert.match(blurred()[0].textContent, /Pilot title 0/);
	assert.equal(await backgroundPort.send({ type: PILOT_AUTO_SCORE, batchId: "fixture", titles: ["Different tab"] }, {
		id: extensionId, url: page.location.href, tab: { id: 2 }, frameId: 0,
	}), null);
	assert.equal(await backgroundPort.send({ type: PILOT_AUTO_SCORE, batchId: "fixture", titles: ["Subframe"] }, {
		id: extensionId, url: page.location.href, tab: { id: 1 }, frameId: 1,
	}), undefined);
	blurred()[0].querySelector("button").click();
	assert.equal(blurred().length, 0);
	assert.equal(requests.length, 1);
	assert.equal(Object.keys(await session.get()).filter(key => key.startsWith("pilotReviewScored:")).length, 2);

	page.history.pushState({}, "", "/watch?v=11111111111");
	page.document.body.innerHTML = `<ytd-watch-flexy><div id="related"><yt-lockup-view-model>
		<h3><a href="/watch?v=22222222222">Fresh watch title</a></h3>
	</yt-lockup-view-model></div></ytd-watch-flexy>`;
	placeCard(page, page.document.querySelector("yt-lockup-view-model"));
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => blurred().length === 1);
	assert.deepEqual(requests.map(items => items[0].title), ["Pilot title 0", "Fresh watch title"]);
	const reopened = openPopup().querySelector("#pilot-auto-toggle");
	await waitFor(() => !reopened.disabled && reopened.textContent === "Disable in this tab");
	assert.equal(reopened.closest("details").open, true);
	reopened.click();
	await waitFor(() => !reopened.disabled && reopened.textContent === "Allow title sharing and enable");
	assert.equal(reopened.ownerDocument.querySelector("#pilot-auto-indicator").textContent, "Off");
	assert.equal(reopened.ownerDocument.querySelector("#pilot-sharing").open, true);
	assert.equal(blurred().length, 0);
	assert.equal((await session.get())[PILOT_METRICS_KEY].automaticBatches, 2);
	assert.equal((await session.get())[PILOT_METRICS_KEY].scoringClicks, 0);
});

test("automatic previews share Shorts discovery within a feed scan and detect reused Shorts cards", async (t) => {
	const requests = [];
	const { page, popup } = setup(t, async (_url, init) => {
		const { items } = JSON.parse(init.body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 1);
	const feed = page.document.querySelector("ytd-rich-grid-renderer");
	const first = feed.querySelector("ytd-rich-item-renderer");
	placeCard(page, first);
	const short = page.document.createElement("ytd-rich-item-renderer");
	short.innerHTML = '<h3><a href="/shorts/fixture">Reused card title</a></h3>';
	placeCard(page, short);
	feed.append(short);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled && short.classList.contains("yt-short-filter-on"));
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "shared-shorts-scan-token";
	toggle.click();
	await waitFor(() => first.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests, [["Pilot title 0"]]);

	await delay(200);
	const queryAll = feed.querySelectorAll.bind(feed);
	let shelfSearches = 0;
	let searchesInFrame;
	feed.querySelectorAll = (selector) => {
		if (selector.startsWith("ytd-reel-shelf-renderer,")) shelfSearches++;
		return queryAll(selector);
	};
	const requestFrame = page.requestAnimationFrame.bind(page);
	page.requestAnimationFrame = (callback) => requestFrame((time) => {
		const before = shelfSearches;
		callback(time);
		if (shelfSearches > before) searchesInFrame ??= shelfSearches - before;
	});
	first.querySelector("a").href += "&feature=fixture";
	await waitFor(() => searchesInFrame !== undefined);
	assert.equal(searchesInFrame, 1);
	assert.equal(first.classList.contains("yt-pilot-preview-blur"), true);
	assert.equal(short.classList.contains("yt-short-filter-on"), true);

	popup.querySelector("#shorts-filter input").click();
	await waitFor(() => !short.classList.contains("yt-short-filter-on"));
	assert.deepEqual(requests, [["Pilot title 0"]]);
	short.querySelector("a").href = "/watch?v=11111111111";
	await waitFor(() => short.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests, [["Pilot title 0"], ["Reused card title"]]);
});

test("a saved automatic strength updates current cards and pending batches without rescoring", async (t) => {
	const requests = [];
	let finishWatchBatch;
	const { page, popup, openPopup, contentPort } = setup(t, async (_url, init) => {
		const { items } = JSON.parse(init.body);
		requests.push(items);
		const watch = requests.length === 2;
		if (watch) await new Promise(resolve => { finishWatchBatch = resolve; });
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC,
			results: items.map(({ id }, index) => ({ id, status: "ok",
				negativeProbability: watch ? 0.87 : [0.96, 0.90, 0.87, 0.99][index],
				contextProbability: index === 3 ? 0.65 : 0.2,
			})) });
	}, 4);
	const cards = Array.from(page.document.querySelectorAll("ytd-rich-item-renderer"));
	cards.forEach(card => placeCard(page, card));
	const selectStrength = async (document, value) => {
		const select = document.querySelector("#pilot-auto-strength");
		await waitFor(() => !select.disabled);
		select.value = value;
		select.dispatchEvent(new document.defaultView.Event("change"));
		await waitFor(() => !select.disabled);
		assert.equal((await document.defaultView.chrome.storage.local.get())[PILOT_AUTO_STRENGTH_KEY], value);
	};
	const blurred = () => [...page.document.querySelectorAll(".yt-pilot-preview-blur")];
	await selectStrength(popup, "weak");
	assert.equal(requests.length, 0);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-strength-test-token";
	toggle.click();
	await waitFor(() => blurred().length === 1);
	assert.deepEqual(blurred(), [cards[0]]);

	const reopened = openPopup();
	await waitFor(() => reopened.querySelectorAll("#pilot-results li").length === 4);
	assert.equal(reopened.querySelector("#pilot-auto-strength").value, "weak");
	assert.equal(reopened.querySelector("#pilot-preview-strength").hidden, true);
	await selectStrength(reopened, "normal");
	assert.deepEqual(blurred(), cards.slice(0, 2));
	assert.match(reopened.querySelector("#pilot-match-criteria").textContent, /89%/);
	cards[0].querySelector("button").click();
	await selectStrength(reopened, "strong");
	assert.deepEqual(blurred(), cards.slice(1, 3));
	assert.match(reopened.querySelector("#pilot-match-criteria").textContent, /86%/);
	assert.equal(requests.length, 1);

	page.history.pushState({}, "", "/watch?v=11111111111");
	page.document.body.innerHTML = `<ytd-watch-flexy><div id="related"><yt-lockup-view-model>
		<h3><a href="/watch?v=22222222222">Fresh watch title</a></h3>
	</yt-lockup-view-model></div></ytd-watch-flexy>`;
	const watchCard = page.document.querySelector("yt-lockup-view-model");
	placeCard(page, watchCard);
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => !!finishWatchBatch);
	const watchPopup = openPopup();
	await waitFor(() => !watchPopup.querySelector("#pilot-auto-strength").disabled);
	assert.equal(watchPopup.querySelector("#pilot-auto-strength").value, "strong");
	await selectStrength(watchPopup, "weak");
	finishWatchBatch();
	let watchState;
	for (let attempt = 0; attempt < 100 && !watchState; attempt++) {
		watchState = await contentPort.send(PILOT_PREVIEW_STATE, popupSender);
		if (!watchState) await delay(25);
	}
	assert.equal(watchState?.rows[0].title, "Fresh watch title");
	const scoredWatchPopup = openPopup();
	await waitFor(() => scoredWatchPopup.querySelectorAll("#pilot-results li").length === 1);
	assert.deepEqual(blurred(), []);
	await selectStrength(scoredWatchPopup, "strong");
	assert.deepEqual(blurred(), [watchCard]);
	assert.equal(requests.length, 2);
});

test("automatic presentation preferences save before scoring and restore cards without rescoring", async (t) => {
	let requests = 0;
	const { page, popup, openPopup } = setup(t, async (_url, init) => {
		requests++;
		return automaticTestResponse(JSON.parse(init.body).items);
	}, 2);
	const [flagged, kept] = page.document.querySelectorAll("ytd-rich-item-renderer");
	for (const card of [flagged, kept]) placeCard(page, card);
	const thumbnail = page.document.createElement("yt-thumbnail-view-model");
	thumbnail.getBoundingClientRect = () => new page.DOMRect(32, 60, 240, 135);
	flagged.prepend(thumbnail);
	const change = async (document, id, value) => {
		const select = document.querySelector(id);
		await waitFor(() => !select.disabled);
		select.value = value;
		select.dispatchEvent(new document.defaultView.Event("change"));
		await waitFor(() => !select.disabled);
	};
	const cover = () => page.document.querySelector(".yt-pilot-thumbnail-blur");
	const recovery = () => page.document.querySelector(".yt-pilot-preview-recovery");
	await change(popup, "#pilot-auto-effect", "hide");
	await waitFor(() => popup.querySelector("#pilot-auto-hover-options").hidden);
	assert.equal(requests, 0);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-effect-test-token";
	toggle.click();
	await waitFor(() => flagged.classList.contains("yt-pilot-preview-hide"));
	assert.equal(recovery().querySelector("[role=status]").textContent, "1 hidden");
	assert.equal(kept.classList.contains("yt-pilot-preview-hide"), false);

	await change(popup, "#pilot-auto-effect", "blur");
	await waitFor(cover);
	assert.equal(recovery(), null);
	await change(popup, "#pilot-auto-hover", "show");
	await waitFor(() => !cover());
	assert.equal(flagged.classList.contains("yt-pilot-preview-blur"), true);
	await change(popup, "#pilot-auto-effect", "hide");
	await waitFor(recovery);

	const reopened = openPopup();
	await waitFor(() => reopened.querySelectorAll("#pilot-results li").length === 2 && !reopened.querySelector("#pilot-auto-effect").disabled);
	assert.equal(reopened.querySelector("#pilot-auto-effect").value, "hide");
	assert.equal(reopened.querySelector("#pilot-auto-hover").value, "show");
	assert.equal(reopened.querySelector("#pilot-preview-presentation").hidden, true);
	recovery().querySelector("button").click();
	assert.equal(recovery(), null);
	await change(reopened, "#pilot-auto-effect", "blur");
	await change(reopened, "#pilot-auto-hover", "blur");
	assert.equal(flagged.classList.contains("yt-pilot-preview-blur"), false);
	assert.equal(cover(), null);
	assert.equal(requests, 1);
});

test("automatic scoring reports a rejected token and an outage and retries the failed titles in place", async (t) => {
	const requests = [];
	const { page, popup, openPopup } = setup(t, async (_url, init) => {
		const { items } = JSON.parse(init.body);
		requests.push({ token: init.headers.Authorization, titles: items.map(({ title }) => title) });
		if (requests.length === 2) return new Response(null, { status: 401 });
		if (requests.length === 3) return new Response(null, { status: 503 });
		return automaticTestResponse(items);
	}, 2);
	const [first, second] = page.document.querySelectorAll("ytd-rich-item-renderer");
	placeCard(page, first);
	placeCard(page, second, page.innerHeight + 500);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "first-test-token";
	toggle.click();
	await waitFor(() => first.classList.contains("yt-pilot-preview-blur"));
	placeCard(page, second);
	page.dispatchEvent(new page.Event("scroll"));
	await waitFor(() => /rejected the pilot token/.test(popup.querySelector("#pilot-auto-status").textContent));
	assert.equal(first.classList.contains("yt-pilot-preview-blur"), true);
	assert.equal(second.classList.contains("yt-pilot-preview-blur"), false);
	assert.equal(requests.length, 2);

	const reopened = openPopup();
	const status = reopened.querySelector("#pilot-auto-status");
	const retry = reopened.querySelector("#pilot-auto-retry");
	await waitFor(() => !retry.hidden && /rejected the pilot token/.test(status.textContent));
	reopened.querySelector("#pilot-token").value = "replacement-test-token";
	retry.click();
	await waitFor(() => !retry.disabled && !retry.hidden && /service is unavailable/.test(status.textContent));
	retry.click();
	await waitFor(() => second.classList.contains("yt-pilot-preview-blur"));
	assert.equal(retry.hidden, true);
	assert.equal(status.textContent, "");
	assert.equal(reopened.querySelector("#pilot-auto-indicator").textContent, "On in this tab");
	assert.deepEqual(requests, [
		{ token: "Bearer first-test-token", titles: ["Pilot title 0"] },
		{ token: "Bearer first-test-token", titles: ["Pilot title 1"] },
		{ token: "Bearer replacement-test-token", titles: ["Pilot title 1"] },
		{ token: "Bearer replacement-test-token", titles: ["Pilot title 1"] },
	]);
});

test("automatic scoring pauses on a batch with no usable scores and retries those titles first", async (t) => {
	const requests = [];
	let recovered = false;
	const { page, popup, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		if (recovered) return automaticTestResponse(items);
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, inputTokens: 123,
			results: items.map(({ id }) => ({ id, status: "unavailable" })) });
	}, 18);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	const retry = popup.querySelector("#pilot-auto-retry");
	const status = popup.querySelector("#pilot-auto-status");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "empty-scores-fixture-token";
	toggle.click();
	await waitFor(() => requests.length === 1);
	page.dispatchEvent(new page.Event("scroll"));
	await delay(225);
	assert.deepEqual(requests.map(batch => batch.length), [16]);
	assert.match(status.textContent, /Automatic scoring paused/);
	assert.equal(retry.hidden, false);
	assert.equal(page.document.querySelector(".yt-pilot-preview-blur"), null);
	const { inputTokens, unavailableScores, workerRequests } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ inputTokens, unavailableScores, workerRequests }, { inputTokens: 123, unavailableScores: 16, workerRequests: 1 });

	recovered = true;
	retry.click();
	await waitFor(() => requests.length === 3 && page.document.querySelectorAll(".yt-pilot-preview-blur").length === 2);
	assert.deepEqual(requests[1], requests[0]);
	assert.deepEqual(requests[2], ["Pilot title 16", "Pilot title 17"]);
	assert.equal(status.textContent, "");
	assert.equal(popup.querySelector("#pilot-auto-indicator").textContent, "On in this tab");
	assert.equal(retry.hidden, true);
});

test("automatic scoring keeps cached results and pauses when none of the remaining titles get a score", async (t) => {
	const token = "partial-cache-fixture-token";
	const requests = [];
	const { page, popup, session, backgroundPort } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		if (requests.length !== 2) return automaticTestResponse(items);
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, inputTokens: 100,
			results: items.map(({ id }) => ({ id, status: "unavailable" })) });
	}, 18);
	await backgroundPort.send({ type: PILOT_SCORE, titles: ["Pilot title 0"], token }, popupSender);
	const cards = page.document.querySelectorAll("ytd-rich-item-renderer");
	cards.forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	const retry = popup.querySelector("#pilot-auto-retry");
	const status = popup.querySelector("#pilot-auto-status");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = token;
	toggle.click();
	await waitFor(() => cards[0].classList.contains("yt-pilot-preview-blur"));
	page.dispatchEvent(new page.Event("scroll"));
	await delay(225);
	assert.deepEqual(requests.map(batch => batch.length), [1, 15]);
	assert.equal(page.document.querySelectorAll(".yt-pilot-preview-blur").length, 1);
	assert.match(status.textContent, /Automatic scoring paused/);
	assert.equal(retry.hidden, false);
	const { cacheHits, inputTokens, unavailableScores } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ cacheHits, inputTokens, unavailableScores }, { cacheHits: 1, inputTokens: 100, unavailableScores: 15 });

	retry.click();
	await waitFor(() => requests.length === 4 && cards[17].classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests[2], [...requests[1], "Pilot title 16"]);
	assert.deepEqual(requests[3], ["Pilot title 17"]);
	assert.equal(cards[0].classList.contains("yt-pilot-preview-blur"), true);
	assert.equal(retry.hidden, true);
});

test("automatic retries stop when the page reaches its batch limit", async (t) => {
	let requests = 0;
	const { page, popup } = setup(t, async () => {
		requests++;
		return new Response(null, { status: 503 });
	}, 1);
	placeCard(page, page.document.querySelector("ytd-rich-item-renderer"));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	const retry = popup.querySelector("#pilot-auto-retry");
	const status = popup.querySelector("#pilot-auto-status");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "failed-page-test-token";
	toggle.click();
	for (let expected = 1; expected < 4; expected++) {
		await waitFor(() => requests === expected && !retry.hidden && !retry.disabled);
		retry.click();
	}
	await waitFor(() => /reached its scoring limit/.test(status.textContent));
	assert.equal(requests, 4);
	assert.equal(retry.hidden, true);
	assert.equal(page.document.querySelector(".yt-pilot-preview-blur"), null);
	assert.equal(toggle.textContent, "Disable in this tab");
});

test("disabling automatic filtering ignores pending scores and re-enabling reuses them from the cache", async (t) => {
	let pending;
	let items;
	let requests = 0;
	const { page, popup, session } = setup(t, async (_url, init) => {
		({ items } = JSON.parse(init.body));
		if (++requests > 1) return automaticTestResponse(items);
		return new Promise((resolve) => { pending = resolve; });
	}, 2);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-test-token";
	toggle.click();
	await waitFor(() => !toggle.disabled && !!pending);
	toggle.click();
	await waitFor(() => toggle.textContent === "Allow title sharing and enable");
	pending(automaticTestResponse(items));
	assert.equal(popup.querySelector("#pilot-auto-indicator").textContent, "Off");
	for (let attempts = 0; !(await session.get())[PILOT_METRICS_KEY] && attempts < 30; attempts++) await delay(10);
	assert.equal((await session.get())[PILOT_METRICS_KEY].automaticBatches, 1);
	assert.equal(page.document.querySelector(".yt-pilot-preview-blur"), null);
	assert.equal(Object.keys(await session.get()).some(key => key.startsWith("pilotReviewScored:")), false);
	toggle.click();
	await waitFor(() => page.document.querySelectorAll(".yt-pilot-preview-blur").length === 1);
	assert.equal(requests, 1);
	const { automaticBatches, workerRequests, cacheHits } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ automaticBatches, workerRequests, cacheHits }, { automaticBatches: 2, workerRequests: 1, cacheHits: 2 });
});

test("disabling automatic filtering before the Worker request is sent stops a queued batch", async (t) => {
	let requests = 0;
	const { page, popup, session } = setup(t, async () => { requests++; return new Response(null, { status: 503 }); }, 2);
	let releaseCooldown;
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	const readSession = session.get;
	session.get = async (key) => {
		if (key === PILOT_COOLDOWN_KEY) await new Promise((resolve) => { releaseCooldown = resolve; });
		return readSession(key);
	};
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-queued-token";
	toggle.click();
	await waitFor(() => !toggle.disabled && !!releaseCooldown);
	toggle.click();
	await waitFor(() => !toggle.disabled && toggle.textContent === "Allow title sharing and enable");
	releaseCooldown();
	let metrics;
	for (let attempts = 0; !metrics && attempts < 30; attempts++) {
		await delay(10);
		metrics = (await session.get())[PILOT_METRICS_KEY];
	}
	assert.equal(metrics?.automaticBatches, 1);
	assert.equal(metrics.workerRequests, 0);
	assert.equal(requests, 0);
});

test("a queued automatic batch sends no titles after the tab navigates to a different video", async (t) => {
	const requests = [];
	const gate = Promise.withResolvers();
	t.after(gate.resolve);
	const { page, popup, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 2, "/watch?v=123456789ab");
	page.document.querySelectorAll("yt-lockup-view-model").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	let queued = false;
	const readSession = session.get;
	session.get = async (key) => {
		if (key === PILOT_COOLDOWN_KEY) {
			queued = true;
			await gate.promise;
		}
		return readSession(key);
	};
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "watch-queued-route-token";
	toggle.click();
	await waitFor(() => queued);
	assert.deepEqual(requests, []);

	page.history.pushState({}, "", "/watch?v=abcdefghijk");
	const feed = page.document.querySelector("#related");
	feed.innerHTML = '<yt-lockup-view-model><h3><a href="/watch?v=11111111111">New Watch recommendation</a></h3></yt-lockup-view-model>';
	const card = feed.querySelector("yt-lockup-view-model");
	placeCard(page, card);
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	gate.resolve();

	await waitFor(() => card.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests, [["New Watch recommendation"]]);
	const { automaticBatches, workerRequests, titlesSent } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ automaticBatches, workerRequests, titlesSent }, { automaticBatches: 2, workerRequests: 1, titlesSent: 1 });
});

test("automatic scoring waits for a visible tab without using a batch slot for a deferred upload", async (t) => {
	const requests = [];
	const gate = Promise.withResolvers();
	t.after(gate.resolve);
	const { page, popup, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 66);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	let hidden = true;
	Object.defineProperty(page.document, "hidden", { get: () => hidden });
	const changeVisibility = (next) => {
		hidden = next;
		page.document.dispatchEvent(new page.Event("visibilitychange"));
	};
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	let queued = false;
	const readSession = session.get;
	session.get = async (key) => {
		if (key === PILOT_COOLDOWN_KEY) {
			queued = true;
			await gate.promise;
		}
		return readSession(key);
	};
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "hidden-tab-fixture-token";
	toggle.click();
	await waitFor(() => toggle.textContent === "Disable in this tab");
	await delay(250);
	assert.equal(queued, false);
	assert.deepEqual(requests, []);

	changeVisibility(false);
	await waitFor(() => queued);
	changeVisibility(true);
	gate.resolve();
	let metrics;
	for (let attempt = 0; !metrics && attempt < 30; attempt++) {
		await delay(10);
		metrics = (await session.get())[PILOT_METRICS_KEY];
	}
	assert.equal(metrics?.workerRequests, 0);
	assert.deepEqual(requests, []);
	assert.equal(popup.querySelector("#pilot-auto-retry").hidden, true);

	changeVisibility(false);
	await waitFor(() => requests.length === 4 && page.document.querySelectorAll(".yt-pilot-preview-blur").length === 4);
	assert.deepEqual(requests.map(batch => batch.length), [16, 16, 16, 16]);
	assert.equal(new Set(requests.flat()).size, 64);
	assert.equal(popup.querySelector("#pilot-auto-indicator").textContent, "On in this tab");
});

test("automatic scrolling scores near cards one batch at a time, preserves reveals, and caps work on the page", async (t) => {
	const requests = [];
	let pending = 0;
	const { page, popup, openPopup } = setup(t, async (_url, init) => {
		assert.equal(++pending, 1);
		const { items } = JSON.parse(init.body);
		requests.push(items);
		await delay(20);
		pending--;
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC,
			results: items.map(({ id }) => ({ id, status: "ok", negativeProbability: 0.96, contextProbability: 0.20 })) });
	}, 16);
	const grid = page.document.querySelector("ytd-rich-grid-renderer");
	const initial = Array.from(grid.children);
	initial.forEach(card => placeCard(page, card));
	const prependDuplicate = (card) => {
		const duplicate = card.cloneNode(true);
		placeCard(page, duplicate);
		grid.prepend(duplicate);
		return duplicate;
	};
	const appendCards = (start, top = 60) => Array.from({ length: 16 }, (_, index) => {
		const next = start + index;
		const card = page.document.createElement("ytd-rich-item-renderer");
		card.innerHTML = `<h3><a href="/watch?v=${String(next).padStart(11, "0")}">Later title ${next}</a></h3>`;
		placeCard(page, card, top);
		grid.append(card);
		return card;
	});
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-scroll-token";
	toggle.click();
	const blurred = () => grid.querySelectorAll(".yt-pilot-preview-blur");
	await waitFor(() => blurred().length === 16);
	initial[0].querySelector("button").click();
	const duplicate = prependDuplicate(initial[0]);
	initial[1].querySelector("a").href = initial[2].querySelector("a").href;
	initial[1].querySelector("a").textContent = "Pilot title 2";
	await waitFor(() => initial[1].querySelector("button")?.getAttribute("aria-label") === "Show video titled Pilot title 2");
	const offscreen = appendCards(16, page.innerHeight + 1200);
	await delay(250);
	assert.equal(requests.length, 1);
	assert.equal(duplicate.classList.contains("yt-pilot-preview-blur"), false);

	offscreen.forEach(card => placeCard(page, card));
	page.dispatchEvent(new page.Event("scroll"));
	await waitFor(() => blurred().length === 31);
	assert.equal(requests[1][0].title, "Later title 16");
	appendCards(32);
	appendCards(48);
	await waitFor(() => blurred().length === 63);
	assert.equal(initial[0].classList.contains("yt-pilot-preview-blur"), false);
	assert.equal(duplicate.classList.contains("yt-pilot-preview-blur"), false);
	appendCards(64);
	page.dispatchEvent(new page.Event("scroll"));
	await delay(250);
	assert.deepEqual(requests.map(batch => batch.length), [16, 16, 16, 16]);
	assert.equal(new Set(requests.flatMap(batch => batch.map(({ title }) => title))).size, 64);

	const reopened = openPopup();
	await waitFor(() => reopened.querySelectorAll("#pilot-results li").length === 64);
	const reopenedToggle = reopened.querySelector("#pilot-auto-toggle");
	await waitFor(() => !reopenedToggle.disabled);
	reopenedToggle.click();
	await waitFor(() => !reopenedToggle.disabled && blurred().length === 0);
	reopenedToggle.click();
	await waitFor(() => !reopenedToggle.disabled && blurred().length === 63);
	await delay(200);
	assert.equal(requests.length, 4);
});

test("Watch playback and tracking parameters preserve revealed cards and the automatic page budget", async (t) => {
	const requests = [];
	const initial = Promise.withResolvers();
	t.after(initial.resolve);
	const { page, popup } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		if (requests.length === 1) await initial.promise;
		return automaticTestResponse(items);
	}, 66, "/watch?v=123456789ab&list=PLfixture&index=1");
	const cards = page.document.querySelectorAll("yt-lockup-view-model");
	cards.forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "watch-page-budget-token";
	toggle.click();
	await waitFor(() => requests.length === 1);
	page.history.replaceState(null, "", "/watch?v=123456789ab&list=PLfixture&index=1&t=10");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await new Promise(resolve => page.requestAnimationFrame(resolve));
	initial.resolve();
	const blurred = () => page.document.querySelectorAll(".yt-pilot-preview-blur");
	await waitFor(() => requests.length === 4 && blurred().length === 4);
	assert.deepEqual(requests.map(batch => batch.length), [16, 16, 16, 16]);
	cards[0].querySelector(".yt-pilot-preview-show").click();
	assert.equal(blurred().length, 3);

	page.history.replaceState(null, "", "/watch?si=share-code&index=1&list=PLfixture&v=123456789ab&t=35&feature=shared_link");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	page.dispatchEvent(new page.Event("scroll"));
	await delay(300);
	assert.equal(requests.length, 4);
	assert.equal(blurred().length, 3);
	assert.equal(cards[0].classList.contains("yt-pilot-preview-blur"), false);

	const related = page.document.querySelector("#related");
	const navigate = (url, title) => {
		page.history.pushState(null, "", url);
		const card = page.document.createElement("yt-lockup-view-model");
		card.innerHTML = '<h3><a href="/watch?v=11111111111"></a></h3>';
		card.querySelector("a").textContent = title;
		placeCard(page, card);
		related.replaceChildren(card);
		page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
		return card;
	};
	const playlistCard = navigate("/watch?v=123456789ab&list=PLnext", "Different playlist recommendation");
	await waitFor(() => playlistCard.classList.contains("yt-pilot-preview-blur"));
	const videoCard = navigate("/watch?v=abcdefghijk&list=PLnext", "Different video recommendation");
	await waitFor(() => videoCard.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests.slice(4), [["Different playlist recommendation"], ["Different video recommendation"]]);
});

test("automatic batch collection reads titles only near the viewport and prioritizes visible cards", async (t) => {
	const requests = [];
	let titleReads = 0;
	const { page, popup } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push({ titles: items.map(({ title }) => title), titleReads });
		return automaticTestResponse(items);
	}, 72);
	const cards = page.document.querySelectorAll("ytd-rich-item-renderer");
	cards.forEach((card, index) => {
		const query = card.querySelector.bind(card);
		card.querySelector = (selector) => {
			if (selector.startsWith('[id="video-title"]')) titleReads++;
			return query(selector);
		};
		placeCard(page, card, index >= 68 ? 60 : page.innerHeight + (index >= 66 ? 200 : 1000));
	});
	placeCard(page, cards[62], 60, -240);
	placeCard(page, cards[63], 60, page.innerWidth);
	placeCard(page, cards[64], -400);
	cards[65].getBoundingClientRect = () => new page.DOMRect(0, 0, 0, 0);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "viewport-read-fixture-token";
	toggle.click();
	await waitFor(() => cards[68].classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests[0], {
		titles: ["Pilot title 68", "Pilot title 69", "Pilot title 70", "Pilot title 71", "Pilot title 66", "Pilot title 67"],
		titleReads: 6,
	});
	assert.equal(requests.length, 1);

	await delay(200);
	const canParse = page.URL.canParse.bind(page.URL);
	let linksChecked = 0;
	let linksCheckedInFrame;
	page.URL.canParse = (url, base) => {
		if (url.startsWith("https://www.youtube.com/watch?")) linksChecked++;
		return canParse(url, base);
	};
	const requestFrame = page.requestAnimationFrame.bind(page);
	page.requestAnimationFrame = (callback) => requestFrame((time) => {
		const before = linksChecked;
		callback(time);
		if (linksChecked > before) linksCheckedInFrame ??= linksChecked - before;
	});
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => linksCheckedInFrame !== undefined);
	assert.equal(linksCheckedInFrame, 1);

	const duplicate = cards[1].querySelector("a");
	duplicate.textContent = "Pilot title 68";
	await waitFor(() => cards[1].classList.contains("yt-pilot-preview-blur"));
	duplicate.href = "/redirect?event=fixture";
	await waitFor(() => !cards[1].classList.contains("yt-pilot-preview-blur"));
	assert.equal(cards[68].classList.contains("yt-pilot-preview-blur"), true);
	assert.equal(requests.length, 1);

	placeCard(page, cards[0]);
	placeCard(page, cards[63], 60, page.innerWidth - 40);
	page.dispatchEvent(new page.Event("scroll"));
	await waitFor(() => cards[0].classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests[1].titles, ["Pilot title 0", "Pilot title 63"]);
	assert.equal(requests.length, 2);
});

test("automatic scoring checks newly visible recommendations when the viewport grows", async (t) => {
	const requests = [];
	const { page, popup } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 2, "/watch?v=123456789ab");
	const [first, second] = page.document.querySelectorAll("yt-lockup-view-model");
	const initialHeight = page.innerHeight;
	let layoutReads = 0;
	first.getBoundingClientRect = () => {
		layoutReads++;
		return new page.DOMRect(32, initialHeight + 400, 240, 135);
	};
	placeCard(page, second, initialHeight + 1200);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "viewport-resize-fixture-token";
	toggle.click();
	await waitFor(() => layoutReads > 0);
	assert.deepEqual(requests, []);

	page.innerHeight += 500;
	page.dispatchEvent(new page.Event("resize"));
	await waitFor(() => first.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests, [["Pilot title 0"]]);
	assert.equal(second.classList.contains("yt-pilot-preview-blur"), false);
});

test("an existing cooldown with no cached scores preserves all four automatic batch slots", async (t) => {
	const requests = [];
	const { page, popup, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return automaticTestResponse(items);
	}, 66);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	await session.set({ [PILOT_COOLDOWN_KEY]: { retryAt: Date.now() + 1_050 } });
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "stored-cooldown-fixture-token";
	toggle.click();
	let metrics;
	for (let attempt = 0; !metrics?.cooldownSkips && attempt < 40; attempt++) {
		await delay(10);
		metrics = (await session.get())[PILOT_METRICS_KEY];
	}
	assert.equal(metrics?.cooldownSkips, 1);
	assert.equal(metrics.workerRequests, 0);
	assert.deepEqual(requests, []);

	await waitFor(() => requests.length >= 3);
	await delay(300);
	assert.deepEqual(requests.map(batch => batch.length), [16, 16, 16, 16]);
	assert.equal(new Set(requests.flat()).size, 64);
	assert.equal(page.document.querySelectorAll(".yt-pilot-preview-blur").length, 4);
});

test("automatic scoring waits for the Worker cooldown before retrying visible titles", async (t) => {
	const requests = [];
	const { page, popup } = setup(t, async (_url, init) => {
		const { items } = JSON.parse(init.body);
		requests.push(items);
		if (requests.length === 1) return new Response(null, { status: 429, headers: { "Retry-After": "1" } });
		return automaticTestResponse(items);
	}, 2);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	toggle.closest("details").open = true;
	popup.querySelector("#pilot-token").value = "automatic-cooldown-token";
	toggle.click();
	await waitFor(() => requests.length === 1);
	page.dispatchEvent(new page.Event("scroll"));
	await delay(250);
	assert.equal(requests.length, 1);
	assert.equal(page.document.querySelector(".yt-pilot-preview-blur"), null);
	await waitFor(() => !!page.document.querySelector(".yt-pilot-preview-blur"));
	assert.deepEqual(requests, [requests[0], requests[0]]);
});

test("the pilot simulates tiered results and applies blur without using credentials or scoring storage", async (t) => {
	let requests = 0;
	const { page, popup, session } = setup(t, async () => {
		requests++;
		return new Response(null, { status: 503 });
	}, 4);
	const simulate = popup.querySelector("#pilot-simulate");
	await waitFor(() => !simulate.disabled);
	assert.equal(popup.querySelector("#pilot-token").value, "");
	simulate.click();
	await waitFor(() => !simulate.disabled);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Simulated scores for 4 recommendations.");
	assert.equal(popup.querySelector("#pilot-metrics-download").disabled, true);

	const strength = popup.querySelector("#pilot-match-strength");
	const flagCount = () => [...popup.querySelectorAll("#pilot-results small")]
		.filter(({ textContent }) => textContent.endsWith("Would flag")).length;
	assert.equal(flagCount(), 2);
	for (const [mode, expected] of [["weak", 1], ["strong", 3]]) {
		strength.value = mode;
		strength.dispatchEvent(new popup.defaultView.Event("change"));
		assert.equal(flagCount(), expected);
	}
	assert.equal(page.document.querySelectorAll(".yt-pilot-preview-blur").length, 0);
	popup.querySelector("#pilot-preview-apply").click();
	await waitFor(() => page.document.querySelectorAll(".yt-pilot-preview-blur").length === 3);
	assert.equal(requests, 0);
	assert.deepEqual(await session.get(), {});
});

test("pilot preview switches cutoffs and can apply and clear a local blur without another request", async (t) => {
	let workerCalls = 0;
	const { page, popup, openPopup } = setup(t, async () => {
		workerCalls++;
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: [
			{ id: "t1", status: "ok", negativeProbability: 0.95, contextProbability: 0.59 },
			{ id: "t2", status: "ok", negativeProbability: 0.89, contextProbability: 0.59 },
			{ id: "t3", status: "ok", negativeProbability: 0.86, contextProbability: 0.2 },
			{ id: "t4", status: "ok", negativeProbability: 0.99, contextProbability: 0.6 },
		] });
	}, 5);
	const preview = popup.querySelector("#pilot-match-preview");
	const strength = popup.querySelector("#pilot-match-strength");
	const outcomes = () => [...popup.querySelectorAll("#pilot-results small")].map(({ textContent }) => textContent.split(" · ").at(-1));
	assert.equal(preview.hidden, true);
	await score(popup, "test-pilot-token");
	assert.equal(preview.hidden, false);
	assert.equal(strength.value, "normal");
	assert.deepEqual(outcomes(), ["Would flag", "Would flag", "Would keep", "Would keep", "Score unavailable"]);

	strength.value = "weak";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	assert.deepEqual(outcomes(), ["Would flag", "Would keep", "Would keep", "Would keep", "Score unavailable"]);
	assert.match(popup.querySelector("#pilot-match-criteria").textContent, /at least 95%.*below 60%/);

	strength.value = "strong";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	assert.deepEqual(outcomes(), ["Would flag", "Would flag", "Would flag", "Would keep", "Score unavailable"]);
	assert.match(popup.querySelector("#pilot-match-criteria").textContent, /at least 86%.*below 60%/);
	assert.equal(workerCalls, 1);
	assert.match(popup.querySelector("#pilot-metrics-values").textContent, /Worker requests attempted1/);
	assert.equal(page.document.querySelectorAll('[class*="yt-neg-filter-on"]').length, 0);

	popup.querySelector("#pilot-preview-apply").click();
	const blurred = () => [...page.document.querySelectorAll(".yt-pilot-preview-blur")].map((card) => card.querySelector("a").textContent);
	await waitFor(() => blurred().length === 3);
	assert.deepEqual(blurred(), ["Pilot title 0", "Pilot title 1", "Pilot title 2"]);
	assert.equal(popup.querySelector("#pilot-preview-status").textContent, "Blurred 3 flagged titles on this page.");

	const reveal = page.document.querySelector(".yt-pilot-preview-show");
	assert.equal(reveal.textContent, "Show this video");
	reveal.click();
	assert.deepEqual(blurred(), ["Pilot title 1", "Pilot title 2"]);
	assert.equal(page.document.activeElement.textContent, "Pilot title 0");

	strength.value = "weak";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => blurred().length === 0);
	assert.equal(popup.querySelector("#pilot-preview-clear").hidden, false);
	strength.value = "strong";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => popup.querySelector("#pilot-preview-status").textContent === "Blurred 2 flagged titles on this page.");
	assert.deepEqual(blurred(), ["Pilot title 1", "Pilot title 2"]);
	popup.querySelector("#pilot-simulate").click();
	await waitFor(() => popup.querySelector("#pilot-status").textContent.startsWith("Simulated scores"));
	const reopened = openPopup();
	await waitFor(() => !reopened.querySelector("#pilot-preview-clear").hidden);
	const reopenedStrength = reopened.querySelector("#pilot-match-strength");
	const reopenedEffect = reopened.querySelector("#pilot-preview-effect");
	const hidden = () => [...page.document.querySelectorAll(".yt-pilot-preview-hide")].map((card) => card.querySelector("a").textContent);
	assert.equal(reopenedStrength.value, "strong");
	reopenedEffect.value = "hide";
	reopenedEffect.dispatchEvent(new reopened.defaultView.Event("change"));
	await waitFor(() => hidden().length === 2);
	assert.deepEqual(hidden(), ["Pilot title 1", "Pilot title 2"]);
	assert.equal(blurred().length, 0);
	reopenedStrength.value = "normal";
	reopenedStrength.dispatchEvent(new reopened.defaultView.Event("change"));
	reopenedEffect.value = "blur";
	reopenedEffect.dispatchEvent(new reopened.defaultView.Event("change"));
	reopenedStrength.value = "strong";
	reopenedStrength.dispatchEvent(new reopened.defaultView.Event("change"));
	await waitFor(() => blurred().length === 2 && !reopened.querySelector("#pilot-preview-clear").disabled);
	assert.deepEqual(blurred(), ["Pilot title 1", "Pilot title 2"]);
	assert.equal(hidden().length, 0);
	reopened.querySelector("#pilot-preview-clear").click();
	await waitFor(() => blurred().length === 0);
	assert.equal(reopened.querySelector("#pilot-preview-status").textContent, "Page preview cleared.");
	assert.equal(reopened.querySelector("#pilot-preview-clear").hidden, true);
	assert.equal(workerCalls, 1);
	reopenedStrength.value = "normal";
	reopenedStrength.dispatchEvent(new reopened.defaultView.Event("change"));
	assert.equal(blurred().length, 0);
	assert.equal(reopened.querySelector("#pilot-preview-apply").hidden, false);
	reopened.querySelector("#pilot-preview-apply").click();
	await waitFor(() => reopened.querySelector("#pilot-preview-status").textContent === "Blurred 1 flagged title on this page.");
	assert.deepEqual(blurred(), ["Pilot title 1"]);

	const feed = page.document.querySelector("ytd-rich-grid-renderer");
	feed.replaceWith(feed.cloneNode(true));
	await score(reopened, "test-pilot-token");
	assert.equal(workerCalls, 2);
	reopenedStrength.value = "strong";
	reopenedStrength.dispatchEvent(new reopened.defaultView.Event("change"));
	reopened.querySelector("#pilot-preview-apply").click();
	await waitFor(() => blurred().length === 2);
	assert.deepEqual(blurred(), ["Pilot title 1", "Pilot title 2"]);
	assert.equal(workerCalls, 2);
});

test("pilot blur skips reused cards and clears when the YouTube route changes", async (t) => {
	const { page, popup } = setup(t, async () => Response.json({
		model: JEV_MODEL,
		rubric: JEV_CONTEXT_RUBRIC,
		results: ["t1", "t2"].map((id) => ({ id, status: "ok", negativeProbability: 0.97, contextProbability: 0.2 })),
	}), 2, "/watch?v=123456789ab");
	await score(popup, "test-pilot-token");
	const [first, second] = page.document.querySelectorAll("yt-lockup-view-model");
	first.querySelector("a").href = "/watch?v=12345678900";
	popup.querySelector("#pilot-preview-apply").click();
	await waitFor(() => second.classList.contains("yt-pilot-preview-blur"));
	assert.equal(first.classList.contains("yt-pilot-preview-blur"), false);

	page.history.pushState(null, "", "/watch?v=12345678901");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => !second.classList.contains("yt-pilot-preview-blur"));
	const strength = popup.querySelector("#pilot-match-strength");
	strength.value = "weak";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => /page changed/.test(popup.querySelector("#pilot-preview-status").textContent));
	assert.equal(page.document.querySelectorAll(".yt-pilot-preview-blur, .yt-pilot-preview-show").length, 0);
});

test("pilot hover modes cover the matching detached player and keep clear previews local to the card", async (t) => {
	let calls = 0;
	const { page, openPopup } = setup(t, async () => {
		calls++;
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: [
			{ id: "t1", status: "ok", negativeProbability: 0.97, contextProbability: 0.2 },
			{ id: "t2", status: "ok", negativeProbability: 0.1, contextProbability: 0.2 },
		] });
	}, 2);
	const [flagged, kept] = page.document.querySelectorAll("ytd-rich-item-renderer");
	const rect = () => new page.DOMRect(0, 0, 200, 120);
	flagged.getBoundingClientRect = rect;
	const hover = (target) => target.dispatchEvent(new page.MouseEvent("pointerover", { bubbles: true }));
	const external = page.document.createElement("ytd-video-preview");
	external.getBoundingClientRect = rect;
	const unrelated = page.document.createElement("video-preview-container");
	unrelated.setAttribute("data-video-id", "00000000001");
	unrelated.getBoundingClientRect = rect;
	const main = page.document.createElement("div");
	main.id = "player-container-inner";
	const player = page.document.createElement("video-preview-container");
	player.getBoundingClientRect = rect;
	main.append(player);
	const inlineWrapper = page.document.createElement("div");
	const inline = page.document.createElement("video");
	inline.getBoundingClientRect = rect;
	inlineWrapper.append(inline);
	flagged.append(inlineWrapper);

	await page.chrome.storage.local.set({ [PILOT_HOVER_MODE_KEY]: "hide" });
	const popup = openPopup();
	const mode = popup.querySelector("#pilot-hover-mode");
	const apply = popup.querySelector("#pilot-preview-apply");
	await score(popup, "test-pilot-token");
	assert.deepEqual(Array.from(mode.options, ({ value }) => value), ["blur", "show"]);
	assert.equal(mode.value, "blur");
	apply.click();
	await waitFor(() => flagged.classList.contains("yt-pilot-preview-blur"));
	hover(flagged);
	const overlay = page.document.createElement("div");
	overlay.append(external);
	page.document.body.append(overlay, unrelated, main);
	await waitFor(() => external.classList.contains("yt-pilot-hover-blur"));
	assert.equal(unrelated.classList.contains("yt-pilot-hover-blur"), false);
	assert.equal(player.classList.contains("yt-pilot-hover-blur"), false);

	await delay(60);
	const queryPlayers = page.document.querySelectorAll.bind(page.document);
	let playerScans = 0;
	page.document.querySelectorAll = (selector) => {
		if (selector.startsWith("ytd-video-preview, video-preview-container")) playerScans++;
		return queryPlayers(selector);
	};
	for (let update = 0; update < 4; update++) {
		const notice = page.document.createElement("div");
		notice.textContent = "Fixture page notice";
		page.document.body.append(notice);
		await delay(40);
		notice.remove();
		await delay(40);
	}
	assert.equal(playerScans, 0);
	overlay.hidden = true;
	await waitFor(() => !external.classList.contains("yt-pilot-hover-blur"));
	overlay.hidden = false;
	await waitFor(() => external.classList.contains("yt-pilot-hover-blur"));
	overlay.remove();
	await waitFor(() => !external.classList.contains("yt-pilot-hover-blur"));
	page.document.body.append(overlay);
	await waitFor(() => external.classList.contains("yt-pilot-hover-blur"));

	hover(external);
	assert.equal(external.classList.contains("yt-pilot-hover-blur"), true);
	hover(kept);
	assert.equal(external.classList.contains("yt-pilot-hover-blur"), false);
	hover(flagged);

	mode.value = "show";
	mode.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => inline.classList.contains("yt-pilot-hover-clear"));
	assert.equal(inlineWrapper.classList.contains("yt-pilot-hover-clear-path"), true);
	assert.equal(external.classList.contains("yt-pilot-hover-blur"), false);

	const reopened = openPopup();
	await waitFor(() => !reopened.querySelector("#pilot-score-submit").disabled);
	const reopenedMode = reopened.querySelector("#pilot-hover-mode");
	assert.equal(reopenedMode.value, "show");
	reopenedMode.value = "blur";
	reopenedMode.dispatchEvent(new reopened.defaultView.Event("change"));
	await waitFor(() => external.classList.contains("yt-pilot-hover-blur"));
	assert.equal(inline.classList.contains("yt-pilot-hover-clear"), false);
	assert.equal(inlineWrapper.classList.contains("yt-pilot-hover-clear-path"), false);
	flagged.querySelector(".yt-pilot-preview-show").click();
	assert.equal(external.classList.contains("yt-pilot-hover-blur"), false);
	assert.equal((await page.chrome.storage.local.get(PILOT_HOVER_MODE_KEY))[PILOT_HOVER_MODE_KEY], "blur");
	assert.equal(calls, 1);
});

test("blur covers the thumbnail even when an unrecognized player sits outside the card", async (t) => {
	const { page, popup } = setup(t, () => assert.fail("The simulation must stay local."), 3);
	const [flagged, , kept] = page.document.querySelectorAll("ytd-rich-item-renderer");
	const thumbnail = page.document.createElement("yt-thumbnail-view-model");
	let position = new page.DOMRect(20, 70, 240, 130);
	let thumbnailReads = 0;
	thumbnail.getBoundingClientRect = () => {
		thumbnailReads++;
		return position;
	};
	flagged.prepend(thumbnail);
	const header = page.document.createElement("ytd-masthead");
	header.getBoundingClientRect = () => new page.DOMRect(0, 0, 900, 45);
	page.document.body.prepend(header);

	const detached = page.document.createElement("unrecognized-hover-player");
	page.document.body.append(detached);
	const simulate = popup.querySelector("#pilot-simulate");
	const apply = popup.querySelector("#pilot-preview-apply");
	const cover = () => page.document.querySelector(".yt-pilot-thumbnail-blur");
	await waitFor(() => !simulate.disabled);
	simulate.click();
	await waitFor(() => !apply.disabled);
	apply.click();
	await waitFor(cover);
	assert.equal(cover().style.top, "70px");
	assert.equal(cover().style.width, "240px");
	detached.dispatchEvent(new page.MouseEvent("pointerover", { bubbles: true }));
	kept.dispatchEvent(new page.MouseEvent("pointerover", { bubbles: true }));
	assert.ok(cover(), "The thumbnail blur must survive pointer retargeting");
	assert.equal(page.document.querySelectorAll(".yt-pilot-thumbnail-blur").length, 1);

	position = new page.DOMRect(20, 20, 240, 130);
	const reveal = flagged.querySelector(".yt-pilot-preview-show");
	reveal.getBoundingClientRect = () => new page.DOMRect(28, 117, 110, 28);
	const beforeScroll = thumbnailReads;
	page.document.dispatchEvent(new page.Event("scroll"));
	await waitFor(() => cover()?.style.top === "45px");
	assert.equal(thumbnailReads - beforeScroll, 1);
	assert.equal(cover().style.height, "105px");
	assert.match(cover().getAttribute("style"), /clip-path:polygon\(evenodd/);

	const mode = popup.querySelector("#pilot-hover-mode");
	mode.value = "show";
	mode.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => !apply.disabled && !cover());
	mode.value = "blur";
	mode.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(cover);
	flagged.querySelector(".yt-pilot-preview-show").click();
	assert.equal(cover(), null);
});

test("the hidden-card count tracks the current page and Show restores only remaining hidden cards", async (t) => {
	let workerCalls = 0;
	const { page, popup } = setup(t, async () => {
		workerCalls++;
		return Response.json({
			model: JEV_MODEL,
			rubric: JEV_CONTEXT_RUBRIC,
			results: ["t1", "t2"].map((id) => ({
				id, status: "ok", negativeProbability: 0.97, contextProbability: 0.2,
			})),
		});
	}, 3, "/watch?v=123456789ab");
	const hidden = () => page.document.querySelectorAll(".yt-pilot-preview-hide");
	const panel = () => page.document.querySelector(".yt-pilot-preview-recovery");
	const effect = popup.querySelector("#pilot-preview-effect");
	const apply = popup.querySelector("#pilot-preview-apply");
	await score(popup, "test-pilot-token");
	effect.value = "hide";
	effect.dispatchEvent(new popup.defaultView.Event("change"));
	assert.equal(apply.textContent, "Hide flagged titles");

	apply.click();
	await waitFor(() => hidden().length === 2);
	assert.equal(panel().querySelector("[role=status]").textContent, "2 hidden");
	assert.equal(panel().querySelector("button").getAttribute("aria-label"), "Show 2 hidden videos");
	assert.equal(page.document.querySelectorAll(".yt-pilot-preview-show").length, 0);

	const [first, second] = hidden();
	first.querySelector("a").href = "/watch?v=12345678900";
	await waitFor(() => hidden().length === 1);
	assert.equal(panel().querySelector("[role=status]").textContent, "1 hidden");
	panel().querySelector("button").click();
	assert.equal(hidden().length, 0);
	assert.equal(panel(), null);
	assert.equal(page.document.activeElement, second.querySelector("a"));

	const strength = popup.querySelector("#pilot-match-strength");
	strength.value = "weak";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => /No flagged cards left/.test(popup.querySelector("#pilot-preview-status").textContent));
	assert.equal(hidden().length, 0);
	assert.equal(workerCalls, 1);

	page.history.pushState(null, "", "/watch?v=12345678901");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await score(popup, "test-pilot-token");
	apply.click();
	await waitFor(() => hidden().length === 2);
	assert.equal(panel().querySelector("[role=status]").textContent, "2 hidden");

	page.history.pushState(null, "", "/watch?v=12345678902");
	page.document.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => panel() === null);
	assert.equal(hidden().length, 0);
});

async function createFixtureBuildDirectory(t, extraFiles = []) {
	const temp = await mkdtemp(join(tmpdir(), "youfilter-build-test-"));
	t.after(() => rm(temp, { recursive: true, force: true }));
	await Promise.all([
		...["src", "public", "manifest.json", "vite.config.js", "package.json", ...extraFiles].map((path) =>
			cp(new URL(path, root), join(temp, path), { recursive: true })),
		symlink(fileURLToPath(new URL("node_modules", root)), join(temp, "node_modules"), "dir"),
	]);
	return temp;
}

async function buildFixture(t, mode, env = {}) {
	const temp = await createFixtureBuildDirectory(t);
	await promisify(execFile)(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--mode", mode], {
		cwd: temp,
		env: { ...process.env, ...env },
		timeout: 30_000,
	});
	return readBuild(join(temp, `dist-${mode}`));
}

test("the hosted pilot build uses one validated HTTPS host and scores through that endpoint", async (t) => {
	for (const origin of [undefined, "", "http://example.com", "https://*.example.com", "https://127.0.0.1",
		"https://localhost", "https://a:b@example.com", "https://example.com:8443", "https://example.com/v1/score",
		"https://example.com?token=1", "https://example.com#route"]) {
		assert.throws(() => hostedScoringOrigin(origin, "YOUFILTER_PILOT_ORIGIN"), /YOUFILTER_PILOT_ORIGIN/);
	}
	const origin = "https://youfilter-fixture.example.com";
	const build = await buildFixture(t, "pilot-hosted", { YOUFILTER_PILOT_ORIGIN: origin + "/" });
	assert.deepEqual(build.manifest.host_permissions, [origin + "/*"]);
	assert.match(build.manifest.name, /hosted scoring pilot/);
	assert.doesNotMatch(build.backgroundScript, /127\.0\.0\.1/);
	const token = "test-hosted-pilot-token";
	let workerCalls = 0;
	const { popup } = setup(t, async (url, init) => {
		workerCalls++;
		assert.equal(url, origin + PILOT_SCORE_PATH);
		assert.equal(init.headers.Authorization, `Bearer ${token}`);
		assert.equal(init.redirect, "error");
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: [
			{ id: "t1", status: "ok", negativeProbability: 0.9, contextProbability: 0.3 },
		] });
	}, 1, "/", build);
	await score(popup, token);
	assert.equal(workerCalls, 1);
	assert.equal(popup.querySelector("#pilot-destination").textContent, "youfilter-fixture.example.com");
	assert.match(popup.querySelector("#pilot-auto-disclosure").textContent, /YouFilter scoring server on Cloudflare and TypeSafe/);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 1 of 1 recommendations.");
});

test("the local release review enables automatic filtering without pilot tools or credentials", async (t) => {
	const build = await buildFixture(t, "release-review", { YOUFILTER_PILOT_ORIGIN: "https://unused.example.com" });
	assert.deepEqual(build.manifest.host_permissions, ["http://127.0.0.1/*"]);
	assert.match(build.manifest.name, /local release review/);
	assert.doesNotMatch(build.popupHtml, /id="pilot-(?:token|tools|simulate|metrics|review|page-counts)"/);
	assert.doesNotMatch(build.popupScript, /Simulated scores|pilot-score-submit/);
	assert.doesNotMatch(build.contentScript, /youfilterPilotCollect|youfilterPilotPreviewCapture/);
	assert.ok(!build.contentScript.includes(PILOT_PAGE_COUNTS));
	assert.doesNotMatch(build.backgroundScript, /youfilterPilotScore|pilotReviewScored:|pilotMetricsV1/);
	const requests = [];
	const { page, popup, session, backgroundPort } = setup(t, async (url, { body, headers }) => {
		assert.equal(url, LOCAL_PILOT_ORIGIN + PUBLIC_SCORE_PATH);
		assert.equal(headers.Authorization, undefined);
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return Response.json({ model: JEV_MODEL, rubric: JEV_NORMAL_WATCH_RUBRIC, results: [
			{ id: items[0].id, status: "ok", negativeProbability: 0.84 },
		] });
	}, 1, "/", build);
	const card = page.document.querySelector("ytd-rich-item-renderer");
	placeCard(page, card);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	assert.ok(popup.querySelector("#shorts-filter"));
	assert.match(popup.querySelector("#pilot-auto-disclosure").textContent, /the local scoring fixture on this device/);
	assert.equal(await backgroundPort.send({ type: PILOT_SCORE, titles: ["Never submitted"], token: "fixture-pilot-token" }, popupSender), undefined);
	await delay(200);
	assert.deepEqual(requests, []);
	toggle.click();
	const blurred = () => card.classList.contains("yt-pilot-preview-blur");
	await waitFor(blurred);
	const strength = popup.querySelector("#pilot-auto-strength");
	strength.value = "weak";
	strength.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => !blurred());
	toggle.click();
	await waitFor(() => toggle.textContent === "Allow title sharing and enable");
	assert.deepEqual(requests, [["Pilot title 0"]]);
	assert.equal((await session.get())[PILOT_TOKEN_KEY], undefined);
});

test("the public release ZIP contains token-free negativity filtering and only its HTTPS scoring host", async (t) => {
	const origin = "https://youfilter-release-fixture.example.com";
	const temp = await createFixtureBuildDirectory(t, ["scripts"]);
	const run = promisify(execFile);
	const build = async (host) => run(process.execPath, ["scripts/packageExtension.mjs", "--version", "0.3.3", "--public-scoring-origin", host], {
		cwd: temp, timeout: 30_000,
	});
	await assert.rejects(build("http://127.0.0.1:8787"), /YOUFILTER_PUBLIC_ORIGIN/);
	await build(`${origin}/`);
	const unpacked = join(temp, "unpacked");
	await run("unzip", ["-q", join(temp, "output/youfilter-0.3.3.zip"), "-d", unpacked]);
	const release = await readBuild(unpacked);
	assert.equal(release.manifest.name, "YouFilter.ai - YouTube Video Filter");
	assert.equal(release.manifest.version, "0.3.3");
	assert.deepEqual(release.manifest.host_permissions, [`${origin}/*`]);
	assert.doesNotMatch(release.popupHtml, /id="pilot-(?:token|access|tools|review|page-counts)"/);
	assert.doesNotMatch(release.backgroundScript, /127\.0\.0\.1|youfilterPilotScore|pilotMetricsV1/);
	assert.ok(!release.contentScript.includes(PILOT_PAGE_COUNTS));

	const requests = [];
	const worker = createWorker(async (_url, { body }) => {
		const { questions } = JSON.parse(body);
		assert.deepEqual(Object.keys(questions), ["t1", "t1_topic"]);
		assert.equal(questions.t1_topic.type, "choice");
		return Response.json({ model: JEV_MODEL, answers: {
			t1: { type: "noul", noul: 0.40 }, t1_topic: { type: "choice", probabilities: {
				distressing_subject: 0.84, explanatory_context: 0.10, ordinary_or_unclear: 0.06,
			} },
		} });
	});
	const publicEnv = {
		SCORING_MODE: "public", PUBLIC_SCORING_ENABLED: "1", TYPESAFE_API_KEY: "fixture-provider-key",
		PUBLIC_RATE_LIMITER: { limit: async () => ({ success: true }) },
		PUBLIC_TITLE_BUDGET: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
	};
	const { page, popup } = setup(t, async (url, init) => {
		assert.equal(url, origin + PUBLIC_SCORE_PATH);
		assert.equal(new Headers(init.headers).has("Authorization"), false);
		const { items } = JSON.parse(init.body);
		requests.push(items);
		const headers = new Headers(init.headers);
		headers.set("CF-Connecting-IP", "192.0.2.10");
		return worker.fetch(new Request(url, { ...init, headers }), publicEnv);
	}, 1, "/", release);
	const card = page.document.querySelector("ytd-rich-item-renderer");
	placeCard(page, card);
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	assert.match(popup.querySelector("#pilot-auto-disclosure").textContent, /Cloudflare and TypeSafe/);
	await delay(175);
	assert.deepEqual(requests, []);
	toggle.click();
	await waitFor(() => card.classList.contains("yt-pilot-preview-blur"));
	assert.deepEqual(requests, [[{ id: "t1", title: "Pilot title 0" }]]);
	toggle.click();
	await waitFor(() => !card.classList.contains("yt-pilot-preview-blur"));

	const { page: pausedPage, popup: pausedPopup } = setup(t, (url, init) => worker.fetch(new Request(url, init), {
		...publicEnv, PUBLIC_SCORING_ENABLED: "0",
	}), 1, "/", release);
	const pausedCard = pausedPage.document.querySelector("ytd-rich-item-renderer");
	placeCard(pausedPage, pausedCard);
	const pausedToggle = pausedPopup.querySelector("#pilot-auto-toggle");
	const notice = pausedPopup.querySelector("#pilot-cooldown-status");
	await waitFor(() => !pausedToggle.disabled);
	assert.equal(notice.hidden, true);
	pausedToggle.click();
	await waitFor(() => !notice.hidden);
	assert.match(notice.textContent, /Title scoring is temporarily paused/);
	assert.equal(pausedCard.classList.contains("yt-pilot-preview-blur"), false);
});

test("pilot cache survives a browser restart, fetches only missing scores, and expires after 24 hours", async (t) => {
	const token = "cache-test-token";
	const requests = [];
	const { popup, openPopup, restartBrowser, advanceClock, session, local } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: items.map(({ id, title }) =>
			requests.length === 1 && title === "Pilot title 1" ? { id, status: "unavailable" }
				: { id, status: "ok", negativeProbability: 0.92, contextProbability: 0.18 }) });
	}, 2);
	await score(popup, token);
	assert.match(popup.querySelector("#pilot-status").textContent, /Scored 1 of 2/);

	advanceClock(23 * 60 * 60_000);
	restartBrowser();
	assert.equal((await session.get())[PILOT_TOKEN_KEY], undefined);
	const reopened = openPopup();
	await score(reopened, token);
	assert.match(reopened.querySelector("#pilot-status").textContent, /Scored 2 of 2 recommendations \(1 cached\)/);
	assert.deepEqual(requests, [["Pilot title 0", "Pilot title 1"], ["Pilot title 1"]]);
	await score(reopened, token);
	assert.match(reopened.querySelector("#pilot-status").textContent, /2 cached/);
	assert.equal(requests.length, 2);

	const cache = (await local.get()).pilotScoreCacheV1;
	assert.doesNotMatch(JSON.stringify(cache), /Pilot title|cache-test-token/);
	advanceClock(60 * 60_000 + 1);
	await score(reopened, token);
	assert.deepEqual(requests.at(-1), ["Pilot title 0"]);
	assert.equal(requests.length, 3);
	assert.match(reopened.querySelector("#pilot-status").textContent, /1 cached/);
});

test("incognito scoring keeps a separate session cache", async (t) => {
	const token = "cache-test-token";
	let requests = 0;
	const { popup, local, session } = setup(t, async (_url, { body }) => {
		requests++;
		const { items } = JSON.parse(body);
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: items.map(({ id }) =>
			({ id, status: "ok", negativeProbability: 0.92, contextProbability: 0.18 })) });
	}, 1);
	await score(popup, token);
	const regularCache = (await local.get()).pilotScoreCacheV1;
	assert.ok(regularCache);
	assert.equal((await session.get()).pilotScoreCacheV1, undefined);

	popup.defaultView.chrome.tabs.query = async () => [{ id: 1, incognito: true }];
	await score(popup, token);
	assert.equal(requests, 2);
	assert.deepEqual((await local.get()).pilotScoreCacheV1, regularCache);
	assert.notEqual((await session.get()).pilotScoreCacheV1.scope, regularCache.scope);
	await score(popup, token);
	assert.match(popup.querySelector("#pilot-status").textContent, /1 cached/);
	assert.equal(requests, 2);
});

test("overlapping pilot batches reuse scores without reserving shared titles twice", async (t) => {
	const token = "overlap-test-token";
	const firstResponse = Promise.withResolvers();
	t.after(firstResponse.resolve);
	const providerBatches = [];
	const reserved = [];
	const worker = createWorker(async (_url, { body }) => {
		const { state, questions } = JSON.parse(body);
		const titles = Object.values(state.titles);
		providerBatches.push(titles);
		if (titles.includes("Shared title")) await firstResponse.promise;
		const answers = Object.fromEntries(Object.keys(questions).map((id) =>
			[id, { type: "noul", noul: id.endsWith("_context") ? 0.15 : 0.96 }]));
		return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: titles.length * 100 } });
	});
	const { backgroundPort, session } = setup(t, (url, init) => worker.fetch(new Request(url, init), {
		TYPESAFE_API_KEY: "fake-provider-key",
		YOUFILTER_PILOT_TOKEN: token,
		PILOT_TITLE_BUDGET: {
			getByName: () => ({
				fetch: async (request) => {
					reserved.push(Number(await request.text()));
					return new Response(null, { status: 204 });
				},
			}),
		},
	}), 0);
	const request = (titles) => backgroundPort.send({ type: PILOT_SCORE, titles, token }, popupSender);
	const first = request(["Shared title", "First title"]);
	await waitFor(() => providerBatches.length === 1);
	const overlapping = request(["Second title", "Shared title"]);
	const disjoint = request(["Disjoint title"]);
	await disjoint;
	assert.deepEqual(providerBatches, [["Shared title", "First title"], ["Disjoint title"]]);
	firstResponse.resolve();
	const [initial, reused] = await Promise.all([first, overlapping]);
	assert.deepEqual(providerBatches, [["Shared title", "First title"], ["Disjoint title"], ["Second title"]]);
	assert.deepEqual(reserved, [2, 1, 1]);
	assert.equal(reused.cachedCount, 1);
	assert.deepEqual(reused.rows.map(({ title }) => title), ["Second title", "Shared title"]);
	assert.deepEqual(reused.rows[1], initial.rows[0]);
	const { titlesSent, cacheHits, workerRequests, inputTokens } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ titlesSent, cacheHits, workerRequests, inputTokens }, { titlesSent: 4, cacheHits: 1, workerRequests: 3, inputTokens: 400 });
});

test("a queued automatic batch honors consent revoked while waiting for a shared score", async (t) => {
	const token = "overlap-consent-token";
	const firstResponse = Promise.withResolvers();
	t.after(firstResponse.resolve);
	const sent = [];
	const { backgroundPort, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		sent.push(items.map(({ title }) => title));
		await firstResponse.promise;
		const results = items.map(({ id }) => ({ id, status: "ok", negativeProbability: 0.96, contextProbability: 0.15 }));
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results });
	}, 0);
	const grantKey = "pilotAutomatic:1";
	await session.set({ [grantKey]: { id: "initial-grant", token } });
	const readSession = session.get;
	let grantReceived = false;
	session.get = async (key) => {
		const values = await readSession(key);
		if (key === grantKey && values[grantKey]) grantReceived = true;
		return values;
	};
	const first = backgroundPort.send({ type: PILOT_SCORE, titles: ["Shared title"], token }, popupSender);
	await waitFor(() => sent.length === 1);
	const automatic = backgroundPort.send({ type: PILOT_AUTO_SCORE, batchId: "fixture", titles: ["Shared title", "Queued title"] },
		{ id: extensionId, url: "https://www.youtube.com/", tab: { id: 1 }, frameId: 0 });
	await waitFor(() => grantReceived);
	await session.remove(grantKey);
	firstResponse.resolve();
	await first;
	assert.equal(await automatic, null);
	assert.deepEqual(sent, [["Shared title"]]);
	const { titlesSent, workerRequests } = (await session.get())[PILOT_METRICS_KEY];
	assert.deepEqual({ titlesSent, workerRequests }, { titlesSent: 1, workerRequests: 1 });
});

test("pilot cache preserves hits during an outage and clears them after token rejection", async (t) => {
	const token = "first-pilot-token";
	let status = 200;
	const requests = [];
	const { popup, session } = setup(t, async (_url, { headers, body }) => {
		const { items } = JSON.parse(body);
		requests.push({ auth: headers.Authorization, titles: items.map(({ title }) => title) });
		if (status !== 200) return new Response(null, { status });
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: [
			{ id: "t1", status: "ok", negativeProbability: 0.60, contextProbability: 0.30 },
		] });
	}, 2);
	await score(popup, token);
	status = 503;
	await score(popup, token);
	assert.deepEqual(requests.at(-1).titles, ["Pilot title 1"]);
	assert.match(popup.querySelector("#pilot-status").textContent, /Scored 1 of 2 recommendations \(1 cached\)/);
	assert.match(popup.querySelector("#pilot-results").textContent, /Pilot title 1Score unavailable/);

	status = 401;
	await score(popup, "different-pilot-token");
	assert.deepEqual(requests.at(-1), { auth: "Bearer different-pilot-token", titles: ["Pilot title 0", "Pilot title 1"] });
	assert.match(popup.querySelector("#pilot-status").textContent, /rejected this pilot token/);

	await score(popup, token);
	assert.deepEqual(requests.at(-1).titles, ["Pilot title 1"]);
	assert.match(popup.querySelector("#pilot-status").textContent, /rejected this pilot token/);
	await score(popup, token);
	assert.deepEqual(requests.at(-1).titles, ["Pilot title 0", "Pilot title 1"]);
	const metrics = (await session.get())[PILOT_METRICS_KEY];
	assert.equal(metrics.workerRequests, 5);
	assert.equal(metrics.workerFailures, 4);
	assert.equal(metrics.tokenReports, 0);
	assert.match(popup.querySelector("#pilot-metrics-values").textContent, /Reported Jev input tokens—/);
});

test("a delayed score cannot restore a cache after the same token was rejected", async (t) => {
	const originalToken = "fixture-old-pilot-token";
	const replacementToken = "fixture-new-pilot-token";
	const delayedResponse = Promise.withResolvers();
	t.after(delayedResponse.resolve);
	const requests = [];
	const { backgroundPort, local } = setup(t, async (_url, { headers, body }) => {
		const { items } = JSON.parse(body);
		const [{ title }] = items;
		const token = headers.Authorization;
		requests.push({ title, token });
		if (title === "Reject this request") return new Response(null, { status: 401 });
		const original = token === `Bearer ${originalToken}`;
		if (original && title === "Pending title") await delayedResponse.promise;
		return Response.json({
			model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC,
			results: items.map(({ id }) => ({
				id, status: "ok", negativeProbability: original ? 0.96 : 0.20, contextProbability: 0.15,
			})),
		});
	}, 0);
	const request = (title, token = originalToken) => backgroundPort.send({ type: PILOT_SCORE, titles: [title], token }, popupSender);
	await request("Earlier cached title");
	const inFlight = request("Pending title");
	await waitFor(() => requests.length === 2);
	assert.deepEqual(await request("Reject this request"), { error: "token" });
	assert.equal((await local.get()).pilotScoreCacheV1, undefined);

	const replacement = await request("Pending title", replacementToken);
	assert.equal(replacement.rows[0].score.negativity, 0.20);
	delayedResponse.resolve();
	assert.deepEqual(await inFlight, { error: "token" });
	const cached = await request("Pending title", replacementToken);
	assert.equal(cached.cachedCount, 1);
	assert.deepEqual(cached.rows, replacement.rows);
	assert.equal(requests.length, 4);

	const authorizedAgain = await request("Earlier cached title");
	assert.equal(authorizedAgain.cachedCount, 0);
	assert.equal(authorizedAgain.rows[0].score.negativity, 0.96);
	assert.equal(requests.length, 5);
});

test("rate-limited scoring keeps cached scores and skips network calls until the pause expires", async (t) => {
	const token = "rate-limit-test-token";
	const requests = [];
	let workerCalls = 0;
	const worker = createWorker(async (_url, { body }) => {
		const { state, questions } = JSON.parse(body);
		requests.push(Object.values(state.titles));
		if (requests.length === 2) return new Response(null, { status: 429, headers: { "Retry-After": "9" } });
		const answers = Object.fromEntries(Object.keys(questions).filter((id) => requests.length !== 1 || id.startsWith("t1"))
			.map((id) => [id, { type: "noul", noul: 0.70 }]));
		return Response.json({ model: JEV_MODEL, answers, usage: { input_tokens: requests.length === 1 ? 500 : 200 } });
	});
	const { popup, openPopup, restartBackground, advanceClock, session } = setup(t, (url, init) => {
		workerCalls++;
		return worker.fetch(new Request(url, init), { TYPESAFE_API_KEY: "fake-provider-key", YOUFILTER_PILOT_TOKEN: token });
	}, 2);
	await score(popup, token);
	await score(popup, token);
	assert.match(popup.querySelector("#pilot-status").textContent, /1 cached.*Try again in \d+ seconds/);
	assert.equal(workerCalls, 2);
	const { retryAt } = (await session.get())[PILOT_COOLDOWN_KEY];
	assert.ok(retryAt > Date.now());

	await session.set({ [PILOT_COOLDOWN_KEY]: retryAt });
	restartBackground();
	const reopened = openPopup();
	await score(reopened, token);
	assert.match(reopened.querySelector("#pilot-status").textContent, /1 cached.*Try again in \d+ seconds/);
	assert.match(reopened.querySelector("#pilot-results").textContent, /Pilot title 1Score unavailable/);
	await score(openPopup(), "another-token");
	assert.equal(workerCalls, 2);
	assert.deepEqual(requests, [["Pilot title 0", "Pilot title 1"], ["Pilot title 1"]]);

	advanceClock(10_000);
	assert.equal(workerCalls, 2);
	await score(reopened, token);
	assert.equal(workerCalls, 3);
	assert.deepEqual(requests.at(-1), ["Pilot title 1"]);
	assert.equal(reopened.querySelector("#pilot-status").textContent, "Scored 2 of 2 recommendations (1 cached).");
	const { workerTimeMs, ...metrics } = (await session.get())[PILOT_METRICS_KEY];
	assert.ok(Number.isSafeInteger(workerTimeMs) && workerTimeMs >= 0);
	assert.deepEqual(metrics, {
		scoringClicks: 5, automaticBatches: 0, titlesChecked: 10, cacheHits: 3, unavailableScores: 5,
		workerRequests: 3, titlesSent: 4, workerFailures: 0, cooldownResponses: 1, cooldownSkips: 2,
		inputTokens: 700, tokenReports: 2,
	});
	const visibleMetrics = reopened.querySelector("#pilot-metrics-values").textContent;
	assert.match(visibleMetrics, /Worker requests attempted3Titles in requests4/);
	assert.match(visibleMetrics, /Reported Jev input tokens700 \(2 of 3 requests\)/);
	assert.doesNotMatch(visibleMetrics, /Pilot title|rate-limit-test-token/);

	// A fresh storage read should export only known counters, even if another popup has updated them.
	await session.set({ [PILOT_METRICS_KEY]: { ...metrics, workerTimeMs: workerTimeMs + 10, title: "Pilot title 0", token } });
	let blob;
	let filename;
	reopened.defaultView.URL.createObjectURL = (download) => { blob = download; return "blob:fixture-metrics"; };
	reopened.defaultView.URL.revokeObjectURL = () => {};
	reopened.defaultView.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
	const download = reopened.querySelector("#pilot-metrics-download");
	assert.equal(download.disabled, false);
	download.click();
	await waitFor(() => filename === "youfilter-pilot-metrics.json");
	assert.equal(blob.type, "application/json");
	assert.deepEqual(JSON.parse(await blob.text()), {
		schema: "youfilter-pilot-metrics-v1", mode: "local", model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, maxBatchSize: 16,
		totals: { ...metrics, workerTimeMs: workerTimeMs + 10 },
	});
	assert.equal(workerCalls, 3);
});

test("the pilot shows the daily reset time for automatic scoring and keeps it across popup and worker restarts", async (t) => {
	let requests = 0;
	const { page, popup, openPopup, restartBackground } = setup(t, async () => {
		requests++;
		return Response.json({ error: "daily_title_limit" }, { status: 429, headers: { "Retry-After": "900" } });
	}, 2);
	page.document.querySelectorAll("ytd-rich-item-renderer").forEach(card => placeCard(page, card));
	const banner = popup.querySelector("#pilot-cooldown-status");
	const toggle = popup.querySelector("#pilot-auto-toggle");
	await waitFor(() => !toggle.disabled);
	assert.equal(banner.hidden, true);
	toggle.closest("details").open = true;
	const token = "budget-cooldown-test-token";
	popup.querySelector("#pilot-token").value = token;
	toggle.click();
	await waitFor(() => !banner.hidden);
	assert.match(banner.textContent, /Daily scoring limit reached\. Try again after .+ \(local time\)\./);
	assert.equal(requests, 1);
	assert.equal(page.document.querySelector(".yt-pilot-preview-blur"), null);

	restartBackground();
	const reopened = openPopup();
	const reopenedBanner = reopened.querySelector("#pilot-cooldown-status");
	await waitFor(() => !reopenedBanner.hidden);
	assert.equal(reopenedBanner.textContent, banner.textContent);
	await score(reopened, token);
	assert.equal(requests, 1);
	assert.equal(reopened.querySelector("#pilot-status").textContent, "");
});

test("a scoring pause keeps cached scores and a later click resumes scoring", async (t) => {
	const token = "test-pilot-token";
	let paused = false;
	let workerCalls = 0;
	let providerCalls = 0;
	const worker = createWorker(async () => {
		providerCalls++;
		return Response.json({ model: JEV_MODEL, answers: {
			t1: { type: "noul", noul: 0.7 }, t1_context: { type: "noul", noul: 0.2 },
		} });
	});
	const { popup, advanceClock } = setup(t, (url, init) => {
		workerCalls++;
		return worker.fetch(new Request(url, init), {
			TYPESAFE_API_KEY: "fake-provider-key", YOUFILTER_PILOT_TOKEN: token, PILOT_SCORING_PAUSED: paused ? "1" : "0",
		});
	}, 2);
	await score(popup, token);
	paused = true;
	await score(popup, token);
	assert.match(popup.querySelector("#pilot-status").textContent, /Scored 1 of 2 recommendations \(1 cached\).*Try again/);
	assert.equal(providerCalls, 1);
	await score(popup, token);
	assert.equal(workerCalls, 2);
	paused = false;
	advanceClock(60_001);
	await score(popup, token);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 2 of 2 recommendations (1 cached).");
	assert.equal(workerCalls, 3);
	assert.equal(providerCalls, 2);
});

test("concurrent pilot requests keep a bounded cache without dropping score writes", async (t) => {
	const { backgroundPort, session, local, advanceClock } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: items.map(({ id }) =>
			({ id, status: "ok", negativeProbability: 0.60, contextProbability: 0.30 })) });
	}, 0);
	const sendBatch = (batch) => backgroundPort.send({
		type: PILOT_SCORE,
		token: "concurrent-pilot-token",
		titles: Array.from({ length: 16 }, (_, index) => `Batch ${batch}, title ${index}`),
	}, popupSender);
	await sendBatch(0);
	advanceClock(1000);
	const results = await Promise.all(Array.from({ length: 128 }, (_, batch) => sendBatch(batch + 1)));
	assert.ok(results.every(({ rows }) => rows.length === 16 && rows.every(({ score }) => score)));
	assert.equal(Object.keys((await local.get()).pilotScoreCacheV1.entries).length, 2_048);
	const metrics = (await session.get())[PILOT_METRICS_KEY];
	assert.equal(metrics.scoringClicks, 129);
	assert.equal(metrics.titlesSent, 2_064);
	assert.equal((await sendBatch(1)).cachedCount, 16);
	assert.equal((await sendBatch(0)).cachedCount, 0);
});

test("blind review saves labels across popup openings and exports benchmark-ready JSON without network access", async (t) => {
	const { page, popup, openPopup, session } = setup(t, () => assert.fail("Blind review must never send titles to the Worker"), 3);
	page.document.querySelector("ytd-rich-item-renderer").getBoundingClientRect = () => ({ bottom: -20 });
	await waitFor(() => !popup.querySelector("#pilot").hidden);
	popup.querySelector("#pilot-review").open = true;
	popup.querySelector("#pilot-review-capture").click();
	await waitFor(() => popup.querySelectorAll("#pilot-review-titles select").length === 3);
	const [keep, flag] = popup.querySelectorAll("#pilot-review-titles select");
	keep.value = "keep";
	keep.dispatchEvent(new popup.defaultView.Event("change"));
	flag.value = "flag";
	flag.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => popup.querySelector("#pilot-review-counts").textContent === "1 keep · 1 flag");
	assert.equal((await session.get())[PILOT_TOKEN_KEY], undefined);
	assert.equal(popup.querySelector("#pilot-results").textContent, "");

	const reopened = openPopup();
	await waitFor(() => reopened.querySelectorAll("#pilot-review-titles select").length === 3);
	assert.equal(reopened.querySelector("#pilot-review-counts").textContent, "1 keep · 1 flag");
	let file;
	let downloaded;
	reopened.defaultView.URL.createObjectURL = (blob) => { file = blob; return "blob:fixture-holdout"; };
	reopened.defaultView.URL.revokeObjectURL = () => {};
	reopened.defaultView.HTMLAnchorElement.prototype.click = function () { downloaded = this.download; };
	reopened.querySelector("#pilot-review-download").click();
	await waitFor(() => downloaded === "youfilter-holdout.json");
	const examples = readHoldoutExamples(await file.text());
	assert.deepEqual(examples.map(({ split, negative, title }) => [split, negative, title]), [
		["holdout", false, "Pilot title 1"], ["holdout", true, "Pilot title 2"],
	]);
});

test("scores shown in this session exclude the matching title from review exports", async (t) => {
	const { popup } = setup(t, async () => Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: [
		{ id: "t1", status: "ok", negativeProbability: 0.89, contextProbability: 0.1 },
	] }), 2);
	await waitFor(() => !popup.querySelector("#pilot").hidden);
	popup.querySelector("#pilot-review-capture").click();
	await waitFor(() => popup.querySelectorAll("#pilot-review-titles select").length === 2);
	const [first, second] = popup.querySelectorAll("#pilot-review-titles select");
	first.value = "keep";
	first.dispatchEvent(new popup.defaultView.Event("change"));
	second.value = "flag";
	second.dispatchEvent(new popup.defaultView.Event("change"));
	await waitFor(() => popup.querySelector("#pilot-review-counts").textContent === "1 keep · 1 flag");
	await score(popup, "test-pilot-token");
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 1 of 2 recommendations.");
	assert.equal(popup.querySelector("#pilot-review-counts").textContent, "0 keep · 1 flag");
	assert.doesNotMatch(popup.querySelector("#pilot-review-titles").textContent, /Pilot title 0/);
	let payload;
	let requested = false;
	popup.defaultView.URL.createObjectURL = (blob) => { payload = blob; return "blob:fixture-holdout"; };
	popup.defaultView.URL.revokeObjectURL = () => {};
	popup.defaultView.HTMLAnchorElement.prototype.click = () => { requested = true; };
	popup.querySelector("#pilot-review-download").click();
	await waitFor(() => requested);
	assert.deepEqual(readHoldoutExamples(await payload.text()).map(({ title }) => title), ["Pilot title 1"]);
});

test("the pilot popup reaches the local Workers runtime and live Jev", { skip: process.env.YOUFILTER_LIVE_PILOT_TEST !== "1" }, async (t) => {
	const key = process.env.TYPESAFE_API_KEY;
	assert.ok(key, "Set TYPESAFE_API_KEY in .env.local");
	const token = randomBytes(32).toString("hex");
	const { createTestHarness } = await import("wrangler");
	const harness = createTestHarness({ workers: [{
		configPath: "worker/wrangler.jsonc",
		env: "pilot",
		secrets: { TYPESAFE_API_KEY: key, YOUFILTER_PILOT_TOKEN: token },
	}] });
	t.after(() => harness.close());
	await harness.listen();
	let calls = 0;
	const { page, popup, openPopup, restartBackground, session } = setup(t, (url, init) => {
		calls++;
		assert.equal(url, PILOT_SCORE_URL);
		return harness.getWorker().fetch(url, init);
	}, 3, "/watch?v=123456789ab");
	await score(popup, token);
	assert.equal(calls, 1);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 3 of 3 recommendations.");
	assert.match(popup.querySelector("#pilot-results").textContent, /Negativity.*Ordinary context/);
	restartBackground();
	const reopened = openPopup();
	await score(reopened, token);
	assert.equal(calls, 1);
	assert.equal(reopened.querySelector("#pilot-status").textContent, "Scored 3 of 3 recommendations (3 cached).");
	const metrics = (await session.get())[PILOT_METRICS_KEY];
	assert.equal(metrics.scoringClicks, 2);
	assert.equal(metrics.titlesChecked, 6);
	assert.equal(metrics.workerRequests, 1);
	assert.equal(metrics.cacheHits, 3);
	assert.equal(metrics.tokenReports, 1);
	assert.ok(metrics.inputTokens > 0);
	assert.match(localBuild.backgroundScript, new RegExp(JEV_CONTEXT_RUBRIC));
	assert.equal(page.document.querySelectorAll('[class*="yt-neg-filter-on"]').length, 0);
});
