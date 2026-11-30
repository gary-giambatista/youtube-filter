import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";
import { JEV_CONTEXT_RUBRIC, JEV_MODEL } from "../src/shared/jev.ts";
import { PILOT_COLLECT, PILOT_SCORE, PILOT_SCORE_URL, PILOT_TOKEN_KEY } from "../src/shared/pilot.ts";
import { createWorker } from "../worker/index.ts";

const build = new URL("../dist-pilot/", import.meta.url);
const read = (path) => readFile(new URL(path, build), "utf8");
const manifest = JSON.parse(await read("manifest.json"));
const popupHtml = await read(manifest.action.default_popup);
const popupPath = popupHtml.match(/<script\b[^>]*\bsrc="\/([^"]+)"/)?.[1];
assert.ok(popupPath);
const [popupScript, contentScript, backgroundScript] = await Promise.all([
	read(popupPath),
	read(manifest.content_scripts.find(({ js }) => js).js[0]),
	read(manifest.background.service_worker),
]);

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

function setup(t, workerFetch, titleCount, route = "/") {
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
	const popup = new JSDOM(popupHtml, { runScripts: "outside-only" });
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
		popup.window.close();
	});
	const storage = {
		local: { get: async () => ({}) },
		onChanged: { addListener: () => {} },
	};
	let sessionValues = {};
	const session = {
		get: async () => structuredClone(sessionValues),
		set: async (values) => { sessionValues = structuredClone(values); },
	};
	const contentPort = createMessagePort();
	const backgroundPort = createMessagePort();
	runInNewContext(backgroundScript, {
		chrome: { runtime: { id: extensionId, getURL, onMessage: backgroundPort.onMessage }, storage: { session } },
		fetch: workerFetch,
		AbortSignal,
	});
	page.window.chrome = {
		runtime: { id: extensionId, getURL, onMessage: contentPort.onMessage, sendMessage: (message) => backgroundPort.send(message, { id: extensionId, url }) },
		storage,
	};
	popup.window.chrome = {
		runtime: { sendMessage: (message) => backgroundPort.send(message, popupSender) },
		storage: { ...storage, session },
		tabs: {
			query: async () => [{ id: 1 }],
			sendMessage: (id, message) => {
				assert.equal(id, 1);
				return contentPort.send(message, popupSender);
			},
		},
	};
	page.window.eval(contentScript);
	popup.window.eval(popupScript);
	return { page: page.window, popup: popup.window.document, contentPort, backgroundPort, session };
}

async function waitFor(predicate) {
	for (let attempt = 0; attempt < 100; attempt++) {
		if (predicate()) return;
		await delay(25);
	}
	assert.ok(predicate(), "Expected the pilot popup to update");
}

async function score(popup, token) {
	const button = popup.querySelector("#pilot button");
	await waitFor(() => !button.disabled);
	popup.querySelector("#pilot-token").value = token;
	button.click();
	await waitFor(() => !button.disabled);
}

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
	assert.equal(popup.querySelector("#negativity-filter").hidden, true);
	assert.equal(calls, 0);
	const webSender = { id: extensionId, url: "https://www.youtube.com/" };
	assert.equal(await contentPort.send(PILOT_COLLECT, webSender), undefined);
	assert.equal(await backgroundPort.send({ type: PILOT_SCORE, titles: ["Untrusted"] }, webSender), undefined);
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

test("the pilot skips unsupported YouTube pages without making a request", async (t) => {
	const { popup } = setup(t, () => assert.fail("Unsupported pages must never send titles"), 2, "/results?search_query=example");
	await score(popup, "test-pilot-token");
	assert.match(popup.querySelector("#pilot-status").textContent, /No recommendations found/);
});

test("the pilot popup reaches the local Workers runtime and live Jev", { skip: process.env.YOUFILTER_LIVE_PILOT_TEST !== "1" }, async (t) => {
	const key = process.env.TYPESAFE_API_KEY;
	assert.ok(key, "Set TYPESAFE_API_KEY in .env.local");
	const token = randomBytes(32).toString("hex");
	const { createTestHarness } = await import("wrangler");
	const harness = createTestHarness({ workers: [{
		configPath: "worker/wrangler.jsonc",
		secrets: { TYPESAFE_API_KEY: key, YOUFILTER_PILOT_TOKEN: token },
	}] });
	t.after(() => harness.close());
	await harness.listen();
	let calls = 0;
	const { page, popup } = setup(t, (url, init) => {
		calls++;
		assert.equal(url, PILOT_SCORE_URL);
		return harness.getWorker().fetch(url, init);
	}, 3, "/watch?v=123456789ab");
	await score(popup, token);
	assert.equal(calls, 1);
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 3 of 3 recommendations.");
	assert.match(popup.querySelector("#pilot-results").textContent, /Negativity.*Ordinary context/);
	assert.match(await read(manifest.background.service_worker), new RegExp(JEV_CONTEXT_RUBRIC));
	assert.equal(page.document.querySelectorAll('[class*="yt-neg-filter-on"]').length, 0);
});
