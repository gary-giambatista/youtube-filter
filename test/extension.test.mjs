import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";

const build = new URL("../dist-mock/", import.meta.url);
const fromBuild = (file) => readFile(new URL(file, build), "utf8");
const manifest = JSON.parse(await fromBuild("manifest.json"));
const [backgroundScript, contentScript, popupHtml] = await Promise.all([
	fromBuild(manifest.background.service_worker),
	fromBuild(manifest.content_scripts.find((entry) => entry.js).js[0]),
	fromBuild(manifest.action.default_popup),
]);

function legacyCard(id, title, tag = "ytd-rich-item-renderer") {
	return `<${tag}><a href="/watch?v=${id}"><span id="video-title">${title}</span></a></${tag}>`;
}

function lockup(id, title) {
	return `<yt-lockup-view-model><yt-lockup-metadata-view-model><h3><a href="/watch?v=${id}">${title}</a></h3></yt-lockup-metadata-view-model></yt-lockup-view-model>`;
}

function setup(t, path, html, userSettings) {
	const page = new JSDOM(html, {
		url: `https://www.youtube.com${path}`,
		pretendToBeVisual: true,
		runScripts: "outside-only",
	});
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
	});
	const listeners = [];
	const requests = [];
	let onMessage;
	const chrome = {
		runtime: {
			onMessage: { addListener: (callback) => { onMessage = callback; } },
			sendMessage: async (message) => new Promise((resolve) => {
				const request = structuredClone(message);
				requests.push(request.titles);
				if (onMessage(request, {}, resolve) !== true) resolve(undefined);
			}),
		},
		storage: {
			local: {
				get: async () => ({ userSettings }),
				set: async (data) => {
					userSettings = data.userSettings;
					for (const listener of listeners) listener({ userSettings: { newValue: userSettings } }, "local");
				},
			},
			onChanged: { addListener: (listener) => listeners.push(listener) },
		},
	};
	runInNewContext(backgroundScript, { chrome, setTimeout });
	page.window.chrome = chrome;
	page.window.eval(contentScript);
	return { page: page.window, chrome, requests };
}

async function waitFor(check) {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (check()) return;
		await delay(20);
	}
	assert.ok(check(), "Expected the extension to update the page");
}

test("initial cards, late titles, and Shorts work through the built mock extension", async (t) => {
	assert.match(manifest.name, /local mock/);
	const { page, requests } = setup(t, "/", `<ytd-browse page-subtype="home"><ytd-rich-grid-renderer>
		${legacyCard("11111111111", "Rage bait headline")}
		<ytd-rich-item-renderer>${lockup("22222222222", "Rage bait headline")}</ytd-rich-item-renderer>
		${legacyCard("33333333333", "[mock:unavailable] outrage")}
		<ytd-rich-item-renderer id="late"><a href="/watch?v=44444444444"></a></ytd-rich-item-renderer>
		<ytd-rich-shelf-renderer id="mixed"><a href="/watch?v=55555555555">Regular link</a>
			<ytm-shorts-lockup-view-model-v2><a href="/shorts/x">Short</a></ytm-shorts-lockup-view-model-v2>
		</ytd-rich-shelf-renderer>
		<ytd-rich-shelf-renderer id="shorts"><a href="/shorts/y">Short shelf</a></ytd-rich-shelf-renderer>
	</ytd-rich-grid-renderer></ytd-browse>`);
	const doc = page.document;
	await waitFor(() => requests.length === 1);
	assert.deepEqual(requests[0], ["Rage bait headline", "[mock:unavailable] outrage"]);
	assert.equal(doc.querySelectorAll(".yt-neg-filter-on-medium").length, 0);
	doc.querySelector("#late a").innerHTML = '<span id="video-title">Late outrage headline</span>';
	await waitFor(() => doc.querySelectorAll(".yt-neg-filter-on-medium").length === 3);
	assert.deepEqual(requests[1], ["Late outrage headline"]);
	assert.equal(doc.querySelector("yt-lockup-view-model").classList.length, 0);
	assert.equal(doc.getElementById("mixed").classList.length, 0);
	assert.ok(doc.querySelector("#mixed ytm-shorts-lockup-view-model-v2.yt-short-filter-on"));
	assert.ok(doc.querySelector("#shorts.yt-short-filter-on"));
});

test("navigation, reused cards, and popup writes update the watch sidebar", async (t) => {
	const { page, chrome, requests } = setup(t, "/", `<ytd-page-manager>
		<ytd-browse page-subtype="home">${legacyCard("11111111111", "Home outrage")}</ytd-browse>
		<ytd-watch-flexy hidden><div id="related">${lockup("22222222222", "Watch outrage")}
			<ytd-reel-shelf-renderer></ytd-reel-shelf-renderer>
		</div></ytd-watch-flexy>
	</ytd-page-manager>`, [
		{ name: "filterBlurOptions", activeSetting: "weak" },
		{ name: "videoHoverPreviewOptions", activeSetting: "hide" },
	]);
	const doc = page.document;
	await waitFor(() => requests.length === 1);
	page.history.pushState({}, "", "/watch?v=aaaaaaaaaaa");
	doc.querySelector("ytd-browse").hidden = true;
	doc.querySelector("ytd-watch-flexy").hidden = false;
	doc.dispatchEvent(new page.Event("yt-navigate-finish"));
	await waitFor(() => requests.length === 2);
	const watch = doc.querySelector("#related yt-lockup-view-model");
	watch.querySelector("a").href = "/watch?v=33333333333";
	watch.querySelector("a").textContent = "Replacement outrage";
	await waitFor(() => requests.length === 3);
	assert.equal(watch.classList.length, 0);
	assert.equal(doc.querySelector("ytd-rich-item-renderer").classList.length, 0);
	await waitFor(() => watch.classList.contains("yt-neg-filter-on-weak"));
	assert.ok(watch.classList.contains("yt-neg-filter-mouseover-hide"));
	assert.ok(doc.querySelector("ytd-reel-shelf-renderer.yt-short-filter-on"));

	const popup = new JSDOM(popupHtml, { runScripts: "outside-only" });
	t.after(() => popup.window.close());
	popup.window.chrome = chrome;
	const popupSource = popup.window.document.querySelector("script[src]").getAttribute("src");
	const popupUrl = new URL(manifest.action.default_popup, "https://extension.test/");
	popup.window.eval(await fromBuild(new URL(popupSource, popupUrl).pathname.slice(1)));
	const blur = popup.window.document.querySelector('[name="strength"][value="weak"]');
	await waitFor(() => blur.checked);
	const negativity = popup.window.document.querySelector('#negativity-filter input[type="checkbox"]');
	const shorts = popup.window.document.querySelector('#shorts-filter input[type="checkbox"]');
	negativity.click();
	shorts.click();
	await waitFor(() => !watch.classList.length && !doc.querySelector(".yt-short-filter-on"));
	assert.equal(requests.length, 3);

	page.history.replaceState({}, "", "/");
	doc.querySelector("ytd-watch-flexy").hidden = true;
	doc.querySelector("ytd-browse").hidden = false;
	page.dispatchEvent(new page.PopStateEvent("popstate"));
	negativity.click();
	await waitFor(() => doc.querySelector("ytd-rich-item-renderer.yt-neg-filter-on-weak"));
});

test("failed worker messages leave the feed usable and queued batches drain", async (t) => {
	const videos = Array.from({ length: 9 }, (_, index) => legacyCard(`1234567890${index}`, `Outrage video ${index}`));
	const { page, chrome } = setup(t, "/", `<ytd-browse page-subtype="home">${videos.join("")}
		<ytd-reel-shelf-renderer></ytd-reel-shelf-renderer></ytd-browse>`);
	const batches = [];
	const send = chrome.runtime.sendMessage;
	chrome.runtime.sendMessage = async (message) => {
		batches.push(message.titles.length);
		if (batches.length === 1) throw new Error("Worker offline");
		return send(message);
	};
	await waitFor(() => page.document.querySelector(".yt-neg-filter-on-medium"));
	assert.deepEqual(batches, [8, 1]);
	assert.equal(page.document.querySelectorAll(".yt-neg-filter-on-medium").length, 1);
	assert.ok(page.document.querySelector(".yt-short-filter-on"));
});
