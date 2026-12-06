import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { JSDOM } from "jsdom";

async function readBuild(dir) {
	const base = new URL(`../${dir}/`, import.meta.url);
	const fromBuild = (file) => readFile(new URL(file.replace(/^\//, ""), base), "utf8");
	const manifest = JSON.parse(await fromBuild("manifest.json"));
	const [backgroundScript, contentScript, popupHtml] = await Promise.all([
		fromBuild(manifest.background.service_worker),
		fromBuild(manifest.content_scripts.find((entry) => entry.js).js[0]),
		fromBuild(manifest.action.default_popup),
	]);
	const popupPath = popupHtml.match(/<script\b[^>]*\bsrc="([^"]+)"/)?.[1];
	assert.ok(popupPath);
	return { manifest, backgroundScript, contentScript, popupHtml, popupScript: await fromBuild(popupPath) };
}

const [mock, production] = await Promise.all([readBuild("dist-mock"), readBuild("dist")]);

function legacyCard(id, title, tag = "ytd-rich-item-renderer") {
	return `<${tag}><a href="/watch?v=${id}"><span id="video-title">${title}</span></a></${tag}>`;
}

function lockup(id, title) {
	return `<yt-lockup-view-model><yt-lockup-metadata-view-model><h3><a href="/watch?v=${id}">${title}</a></h3></yt-lockup-metadata-view-model></yt-lockup-view-model>`;
}

function setup(t, path, html, userSettings, build = mock) {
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
				get: async () => ({ userSettings: structuredClone(userSettings) }),
				set: async (data) => {
					userSettings = structuredClone(data.userSettings);
					for (const listener of listeners) listener({ userSettings: { newValue: userSettings } }, "local");
				},
			},
			onChanged: { addListener: (listener) => listeners.push(listener) },
		},
	};
	runInNewContext(build.backgroundScript, { chrome, setTimeout });
	page.window.chrome = chrome;
	page.window.eval(build.contentScript);
	function openPopup() {
		const popup = new JSDOM(build.popupHtml, { runScripts: "outside-only" });
		t.after(() => popup.window.close());
		popup.window.chrome = chrome;
		popup.window.eval(build.popupScript);
		return popup.window.document;
	}
	return { page: page.window, chrome, requests, openPopup };
}

async function waitFor(check) {
	for (let attempt = 0; attempt < 60; attempt++) {
		if (check()) return;
		await delay(20);
	}
	assert.ok(check(), "Expected the extension to update the page");
}

test("the production build preserves v0.2 settings and only runs local Shorts filtering", async (t) => {
	const preferences = [
		{ name: "negativityFilterToggleState", type: "filter", selector: "#negativity-filter", enabled: true },
		{ name: "shortsFilterToggleState", type: "filter", selector: "#shorts-filter", enabled: false },
		{ name: "filterBlurOptions", type: "setting", selector: "#filter-blur-options", activeSetting: "strong" },
		{ name: "videoHoverPreviewOptions", type: "setting", selector: "#video-hover-preview-options", activeSetting: "hide" },
	];
	const { page, chrome, requests, openPopup } = setup(t, "/", `<ytd-browse page-subtype="home">
		${legacyCard("11111111111", "Outrage headline")}
		<ytd-reel-shelf-renderer></ytd-reel-shelf-renderer>
	</ytd-browse>`, preferences, production);
	assert.equal(production.manifest.host_permissions, undefined);
	const popup = openPopup();
	assert.equal(popup.querySelector("#pilot, #negativity-filter"), null);
	assert.match(popup.body.textContent, /Negative video filtering is currently unavailable/);
	await waitFor(() => popup.querySelector("#shorts-filter .toggle-status").textContent === "Disabled");
	const shorts = popup.querySelector("#shorts-filter input");
	const shelf = page.document.querySelector("ytd-reel-shelf-renderer");
	assert.equal(shorts.checked, false);
	assert.equal(shelf.classList.contains("yt-short-filter-on"), false);
	shorts.click();
	await waitFor(() => shelf.classList.contains("yt-short-filter-on"));
	assert.deepEqual((await chrome.storage.local.get()).userSettings, preferences.map((entry) =>
		entry.name === "shortsFilterToggleState" ? { ...entry, enabled: true } : entry));
	shorts.click();
	await waitFor(() => !shelf.classList.contains("yt-short-filter-on"));
	assert.deepEqual((await chrome.storage.local.get()).userSettings, preferences);
	assert.equal(page.document.querySelector("ytd-rich-item-renderer").className, "");
	assert.deepEqual(requests, []);
});

test("initial cards, late titles, and Shorts work through the built mock extension", async (t) => {
	assert.match(mock.manifest.name, /local mock/);
	assert.doesNotMatch(mock.popupHtml, /id="pilot"/);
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

test("metadata edits skip feed scans while title and link edits still update filtering", async (t) => {
	const { page, requests } = setup(t, "/", `<ytd-browse page-subtype="home">
		<ytd-rich-item-renderer id="video">
			<a href="/watch?v=11111111111"><span id="video-title"><b>Outrage headline</b></span></a>
			<span id="views">100 views</span>
		</ytd-rich-item-renderer>
	</ytd-browse>`);
	const doc = page.document;
	const card = doc.getElementById("video");
	await waitFor(() => card.classList.contains("yt-neg-filter-on-medium"));
	const requestFrame = page.requestAnimationFrame.bind(page);
	let scans = 0;
	page.requestAnimationFrame = (callback) => {
		scans++;
		return requestFrame(callback);
	};
	const views = doc.getElementById("views");
	for (let index = 0; index < 4; index++) {
		views.firstChild.data = `${101 + index} views`;
		views.textContent = `${201 + index} views`;
		views.title = `${201 + index} views since publishing`;
		await delay(40);
	}
	assert.equal(scans, 0);
	assert.deepEqual(requests, [["Outrage headline"]]);

	const title = doc.getElementById("video-title");
	title.firstChild.firstChild.data = "Camera review";
	await waitFor(() => requests.length === 2 && !card.classList.contains("yt-neg-filter-on-medium"));
	title.firstChild.textContent = "A cooking guide";
	await waitFor(() => requests.length === 3);
	title.title = "Updated outrage headline";
	await waitFor(() => requests.length === 4 && card.classList.contains("yt-neg-filter-on-medium"));
	assert.deepEqual(requests.flat(), ["Outrage headline", "Camera review", "A cooking guide", "Updated outrage headline"]);
	card.querySelector("a").href = "/shorts/fixture";
	await waitFor(() => card.classList.contains("yt-short-filter-on"));
	assert.equal(requests.length, 4);
});

test("navigation, reused cards, and popup writes update the watch sidebar", async (t) => {
	const { page, requests, openPopup } = setup(t, "/", `<ytd-page-manager>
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

	const popup = openPopup();
	const blur = popup.querySelector('[name="strength"][value="weak"]');
	await waitFor(() => blur.checked);
	const negativity = popup.querySelector('#negativity-filter input[type="checkbox"]');
	const shorts = popup.querySelector('#shorts-filter input[type="checkbox"]');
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
