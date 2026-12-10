import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { JSDOM } from "jsdom";
import { compareReviews } from "../eval/compareReviews.ts";
import { prepareReviews } from "../eval/holdout.ts";
import { makeHoldoutExamples } from "../eval/jev.ts";
import { readReviewPacketTitles, renderReviewPacket } from "../eval/reviewPacket.ts";
import { HOLDOUT_SCHEMA, readHoldout } from "../src/shared/holdout.ts";

test("review packets mix scored disagreements with controls without disclosing old labels", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "youfilter-review-packet-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const labels = join(folder, "labels.json");
	const exclusions = join(folder, "prior.tsv");
	const report = join(folder, "report.json");
	const items = [
		{ title: "A careful review", label: "keep" },
		{ title: "An explicit insult", label: "flag" },
		{ title: "A charged sports headline", label: "keep" },
		{ title: "A hostile borderline title", label: "flag" },
		{ title: "Unavailable hostile title", label: "flag" },
		{ title: "Old training headline", label: "keep" },
	];
	await Promise.all([
		writeFile(labels, JSON.stringify({ schema: HOLDOUT_SCHEMA, items })),
		writeFile(exclusions, "calibration\tkeep\tOld training headline\n"),
	]);
	const prepared = await prepareReviews([labels], [exclusions]);
	const caseId = (name) => makeHoldoutExamples(prepared.items).find(({ title }) => title === name).id;
	const missing = caseId("Unavailable hostile title");
	const run = { missingIds: [missing], falsePositiveIds: [caseId("A charged sports headline")],
		falseNegativeIds: [caseId("A hostile borderline title"), missing] };
	await writeFile(report, JSON.stringify({ sample: prepared.sample, rubric: "internal-rubric-name", baseline: run, batched: [run] }));
	const runPacket = (...args) => promisify(execFile)(process.execPath, ["eval/reviewPacket.ts", "--report", report, ...args, labels]);
	const html = (await runPacket("--exclude", exclusions)).stdout;
	assert.equal(html, (await runPacket("--exclude", exclusions)).stdout);
	assert.doesNotMatch(html, /internal-rubric-name|falsePositiveIds|Old training headline|Unavailable hostile title/);
	const { window } = new JSDOM(html);
	assert.deepEqual(JSON.parse(window.document.querySelector("#titles").textContent).sort(),
		["A careful review", "A charged sports headline", "A hostile borderline title", "An explicit insult"]);
	window.close();
	await assert.rejects(runPacket(), /does not match the supplied labels and exclusions/);
});

test("fresh packets deduplicate titles and exclude previous datasets before review", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "youfilter-fresh-packet-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const input = join(folder, "fresh.txt");
	const corpus = join(folder, "development.tsv");
	const review = join(folder, "tuned-review.json");
	await Promise.all([
		writeFile(input, "FRESH ONE\r\nfresh   one\r\n\r\nold   news\r\nOLD REVIEW\r\nFresh two\r\n"),
		writeFile(corpus, "calibration\tkeep\tOld news\n"),
		writeFile(review, JSON.stringify({ schema: HOLDOUT_SCHEMA, items: [{ title: "Old review", label: "flag" }] })),
	]);
	const runPacket = (...args) => promisify(execFile)(process.execPath, ["eval/reviewPacket.ts", "--fresh", input,
		"--exclude", corpus, "--exclude", review, ...args]);
	const { stdout } = await runPacket();
	assert.deepEqual(readReviewPacketTitles(stdout).sort(), ["FRESH ONE", "Fresh two"]);
	assert.match(stdout, /data-filename="youfilter-holdout\.json"/);
	assert.match(stdout, /Plainly worded titles about war, fatal events, or major financial crashes can qualify/);
	assert.doesNotMatch(stdout, /old   news|OLD REVIEW|development\.tsv|tuned-review\.json/);
	await assert.rejects(runPacket("--report", review), /Usage:/);
	await writeFile(input, "old news\nold review\n");
	await assert.rejects(runPacket(), /No fresh titles remain/);
});

test("the offline review exports only the reviewer's chosen labels and treats titles as text", async (t) => {
	const hostileMarkup = "Literal </script><script>throw Error('unexpected')</script> title";
	const { window } = new JSDOM(renderReviewPacket(["Neutral title", hostileMarkup, "Skip this title"]), { runScripts: "outside-only" });
	t.after(() => window.close());
	const doc = window.document;
	const scripts = doc.querySelectorAll("script");
	assert.equal(scripts.length, 2);
	window.Blob = Blob;
	let payload;
	let filename;
	window.URL.createObjectURL = (blob) => { payload = blob; return "blob:review"; };
	window.URL.revokeObjectURL = () => {};
	window.HTMLAnchorElement.prototype.click = function () { filename = this.download; };
	window.eval(scripts[1].textContent);
	assert.equal(doc.querySelectorAll("legend")[1].textContent, hostileMarkup);
	assert.equal(doc.querySelector("#download").disabled, true);
	doc.querySelector('input[name="0"][value="keep"]').click();
	doc.querySelector('input[name="1"][value="flag"]').click();
	assert.equal(doc.querySelector("#progress").textContent, "2 of 3 labeled");
	doc.querySelector("#download").click();
	assert.equal(filename, "youfilter-second-review.json");
	assert.deepEqual(readHoldout(JSON.parse(await payload.text())), [
		{ title: "Neutral title", label: "keep" }, { title: hostileMarkup, label: "flag" },
	]);
});

test("the offline packet resumes saved labels and rejects imports that could replace a draft", async (t) => {
	const html = renderReviewPacket(["First title", "Second title", "Third title"], "holdout");
	const { window } = new JSDOM(html, { runScripts: "outside-only" });
	t.after(() => window.close());
	const doc = window.document;
	window.eval(doc.querySelectorAll("script")[1].textContent);
	const load = doc.querySelector("#load-labels");
	const status = doc.querySelector("#load-status");
	const progress = doc.querySelector("#progress");
	const label = (index, value) => doc.querySelector(`input[name="${index}"][value="${value}"]`);
	const resume = async (items) => {
		const input = JSON.stringify({ schema: HOLDOUT_SCHEMA, items });
		Object.defineProperty(load, "files", {
			configurable: true, value: [{ size: Buffer.byteLength(input), text: async () => input }],
		});
		load.dispatchEvent(new window.Event("change"));
		await new Promise(setImmediate);
	};

	await resume([{ title: "First title", label: "keep" }]);
	assert.equal(label(0, "keep").checked, true);
	assert.equal(progress.textContent, "1 of 3 labeled");
	assert.equal(status.textContent, "Loaded 1 saved label.");
	let scrolled;
	label(1, "").closest("fieldset").scrollIntoView = function () { scrolled = this; };
	doc.querySelector("#next-title").click();
	assert.equal(doc.activeElement, label(1, ""));
	assert.equal(scrolled, label(1, "").closest("fieldset"));
	label(1, "flag").click();

	const third = { title: "Third title", label: "keep" };
	await resume([third, { title: "Other packet's title", label: "flag" }]);
	assert.match(status.textContent, /outside this review packet/);
	await resume([third, third]);
	assert.match(status.textContent, /duplicate labels/);
	await resume([third, { title: "Second title", label: "keep" }]);
	assert.match(status.textContent, /conflicts with a label on this page/);
	assert.equal(label(1, "flag").checked, true);
	assert.equal(label(2, "").checked, true);
	assert.equal(progress.textContent, "2 of 3 labeled");

	await resume([third]);
	assert.equal(label(2, "keep").checked, true);
	assert.equal(progress.textContent, "3 of 3 labeled");
	assert.equal(doc.querySelector("#next-title").disabled, true);
	assert.equal(doc.querySelector("#download").disabled, false);
});

test("review comparison scopes agreement to the packet and counts skipped or unassigned titles separately", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "youfilter-compare-reviews-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const originalPath = join(folder, "original.json");
	const secondPath = join(folder, "second.json");
	const packetPath = join(folder, "packet.html");
	const original = [
		{ title: "An ordinary guide", label: "keep" }, { title: "A hostile reaction", label: "flag" },
		{ title: "A vague warning", label: "keep" }, { title: "A direct insult", label: "flag" },
		{ title: "Unanswered title", label: "keep" }, { title: "Outside the packet", label: "keep" },
	];
	const second = [
		{ title: "AN   ORDINARY GUIDE ", label: "keep" }, { title: "A HOSTILE REACTION", label: "keep" },
		{ title: "A vague warning", label: "flag" }, { title: "A direct insult", label: "flag" },
		{ title: "Outside the packet", label: "keep" }, { title: "Another review's title", label: "keep" },
	];
	const titles = original.slice(0, 5).toReversed().map(({ title }) => title);
	await Promise.all([
		writeFile(originalPath, JSON.stringify({ schema: HOLDOUT_SCHEMA, items: original })),
		writeFile(secondPath, JSON.stringify({ schema: HOLDOUT_SCHEMA, items: second })),
		writeFile(packetPath, renderReviewPacket(titles)),
	]);
	const args = ["eval/compareReviews.ts", "--packet", packetPath, originalPath, secondPath];
	const { stdout } = await promisify(execFile)(process.execPath, args);
	const report = JSON.parse(stdout);
	assert.deepEqual(report.sources, { reference: "original.json", review: "second.json", packet: "packet.html" });
	assert.deepEqual(report.counts, { assigned: 5, compared: 4, unreviewed: 1, outsideAssignment: 2, agreed: 2, disagreed: 2 });
	assert.equal(report.agreementRate, 0.5);
	assert.deepEqual(report.transitions, { keep: { keep: 1, flag: 1 }, flag: { keep: 1, flag: 1 } });
	assert.deepEqual(report.disagreements, [
		{ title: "A vague warning", reference: "keep", review: "flag" },
		{ title: "A hostile reaction", reference: "flag", review: "keep" },
	]);
	assert.equal(compareReviews(original, second).counts.compared, 5);
	assert.equal(compareReviews(original, []).agreementRate, null);
	await writeFile(packetPath, renderReviewPacket(["Wrong packet title"]));
	await assert.rejects(promisify(execFile)(process.execPath, args), /absent from the reference labels/);
});
