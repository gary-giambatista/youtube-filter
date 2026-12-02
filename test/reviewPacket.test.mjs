import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { JSDOM } from "jsdom";
import { prepareReviews } from "../eval/holdout.ts";
import { makeHoldoutExamples } from "../eval/jev.ts";
import { renderReviewPacket } from "../eval/reviewPacket.ts";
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
