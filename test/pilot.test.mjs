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
import { hostedPilotOrigin, LOCAL_PILOT_ORIGIN, PILOT_COLLECT, PILOT_SCORE, PILOT_SCORE_PATH, PILOT_TOKEN_KEY } from "../src/shared/pilot.ts";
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
	const storage = {
		local: { get: async () => ({}) },
		onChanged: { addListener: () => {} },
	};
	const sessionValues = {};
	const session = {
		get: async () => structuredClone(sessionValues),
		set: async (values) => { Object.assign(sessionValues, structuredClone(values)); },
		remove: async (key) => { delete sessionValues[key]; },
	};
	const contentPort = createMessagePort();
	let backgroundPort;
	let clockOffset = 0;
	function restartBackground() {
		backgroundPort = createMessagePort();
		runInNewContext(backgroundScript, {
			chrome: { runtime: { id: extensionId, getURL, onMessage: backgroundPort.onMessage }, storage: { session } },
			fetch: workerFetch,
			AbortSignal,
			performance,
			TextEncoder,
			crypto: webcrypto,
			Date: class extends Date { static now() { return Date.now() + clockOffset; } },
		});
	}
	restartBackground();
	page.window.chrome = {
		runtime: { id: extensionId, getURL, onMessage: contentPort.onMessage, sendMessage: (message) => backgroundPort.send(message, { id: extensionId, url }) },
		storage,
	};
	function openPopup() {
		const { window } = new JSDOM(popupHtml, { runScripts: "outside-only" });
		popupWindows.push(window);
		window.TextEncoder = TextEncoder;
		window.Blob = Blob;
		Object.defineProperty(window.crypto, "subtle", { value: webcrypto.subtle });
		window.chrome = {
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
		window.eval(popupScript);
		return window.document;
	}
	page.window.eval(contentScript);
	return { page: page.window, popup: openPopup(), openPopup, contentPort, backgroundPort, session, restartBackground,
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

test("the pilot skips unsupported YouTube pages without making a request", async (t) => {
	const { popup } = setup(t, () => assert.fail("Unsupported pages must never send titles"), 2, "/results?search_query=example");
	await score(popup, "test-pilot-token");
	assert.match(popup.querySelector("#pilot-status").textContent, /No recommendations found/);
});

test("pilot preview switches cutoffs without rescoring and honors the ordinary context limit", async (t) => {
	let workerCalls = 0;
	const { page, popup } = setup(t, async () => {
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
});

test("the hosted pilot build uses one validated HTTPS host and scores through that endpoint", async (t) => {
	for (const origin of [undefined, "", "http://example.com", "https://*.example.com", "https://127.0.0.1",
		"https://localhost", "https://a:b@example.com", "https://example.com:8443", "https://example.com/v1/score",
		"https://example.com?token=1", "https://example.com#route"]) {
		assert.throws(() => hostedPilotOrigin(origin), /YOUFILTER_PILOT_ORIGIN/);
	}
	const origin = "https://youfilter-fixture.example.com";
	const temp = await mkdtemp(join(tmpdir(), "youfilter-hosted-test-"));
	t.after(() => rm(temp, { recursive: true, force: true }));
	await Promise.all([
		...["src", "public", "manifest.json", "vite.config.js", "package.json"].map((path) =>
			cp(new URL(path, root), join(temp, path), { recursive: true })),
		symlink(fileURLToPath(new URL("node_modules", root)), join(temp, "node_modules"), "dir"),
	]);
	await promisify(execFile)(process.execPath, ["node_modules/vite/bin/vite.js", "build", "--mode", "pilot-hosted"], {
		cwd: temp,
		env: { ...process.env, YOUFILTER_PILOT_ORIGIN: origin + "/" },
		timeout: 30_000,
	});
	const build = await readBuild(join(temp, "dist-pilot-hosted"));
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
	assert.equal(popup.querySelector("#pilot-status").textContent, "Scored 1 of 1 recommendations.");
});

test("pilot cache survives a worker restart, fetches only missing scores, and expires", async (t) => {
	const token = "cache-test-token";
	const requests = [];
	const { popup, openPopup, restartBackground, advanceClock, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		requests.push(items.map(({ title }) => title));
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: items.map(({ id, title }) =>
			requests.length === 1 && title === "Pilot title 1" ? { id, status: "unavailable" }
				: { id, status: "ok", negativeProbability: 0.92, contextProbability: 0.18 }) });
	}, 2);
	await score(popup, token);
	assert.match(popup.querySelector("#pilot-status").textContent, /Scored 1 of 2/);

	restartBackground();
	const reopened = openPopup();
	await score(reopened, token);
	assert.match(reopened.querySelector("#pilot-status").textContent, /Scored 2 of 2 recommendations \(1 cached\)/);
	assert.deepEqual(requests, [["Pilot title 0", "Pilot title 1"], ["Pilot title 1"]]);
	await score(reopened, token);
	assert.match(reopened.querySelector("#pilot-status").textContent, /2 cached/);
	assert.equal(requests.length, 2);

	const cache = (await session.get()).pilotScoreCacheV1;
	assert.doesNotMatch(JSON.stringify(cache), /Pilot title|cache-test-token/);
	advanceClock(5 * 60_000 + 1);
	await score(reopened, token);
	assert.deepEqual(requests.at(-1), ["Pilot title 0", "Pilot title 1"]);
	assert.equal(requests.length, 3);
	assert.doesNotMatch(reopened.querySelector("#pilot-status").textContent, /cached/);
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
	assert.ok((await session.get()).pilotScoreCooldown > Date.now());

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
		scoringClicks: 5, titlesChecked: 10, cacheHits: 3, unavailableScores: 5,
		workerRequests: 3, titlesSent: 4, workerFailures: 0, cooldownResponses: 1, cooldownSkips: 2,
		inputTokens: 700, tokenReports: 2,
	});
	const visibleMetrics = reopened.querySelector("#pilot-metrics-values").textContent;
	assert.match(visibleMetrics, /Worker requests attempted3Titles in requests4/);
	assert.match(visibleMetrics, /Reported Jev input tokens700 \(2 of 3 requests\)/);
	assert.doesNotMatch(visibleMetrics, /Pilot title|rate-limit-test-token/);
});

test("concurrent pilot requests keep a bounded cache without dropping score writes", async (t) => {
	const { backgroundPort, session } = setup(t, async (_url, { body }) => {
		const { items } = JSON.parse(body);
		return Response.json({ model: JEV_MODEL, rubric: JEV_CONTEXT_RUBRIC, results: items.map(({ id }) =>
			({ id, status: "ok", negativeProbability: 0.60, contextProbability: 0.30 })) });
	}, 0);
	const sendBatch = (batch) => backgroundPort.send({
		type: PILOT_SCORE,
		token: "concurrent-pilot-token",
		titles: Array.from({ length: 16 }, (_, index) => `Batch ${batch}, title ${index}`),
	}, popupSender);
	const results = await Promise.all(Array.from({ length: 17 }, (_, batch) => sendBatch(batch)));
	assert.ok(results.every(({ rows }) => rows.length === 16 && rows.every(({ score }) => score)));
	const stored = await session.get();
	assert.equal(Object.keys(stored.pilotScoreCacheV1.entries).length, 256);
	assert.equal(stored[PILOT_METRICS_KEY].scoringClicks, 17);
	assert.equal(stored[PILOT_METRICS_KEY].titlesSent, 272);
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
