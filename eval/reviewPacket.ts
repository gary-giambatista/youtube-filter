import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { HOLDOUT_SCHEMA, titleIdentity } from "../src/shared/holdout.ts";
import { prepareReviews, readExclusionFile } from "./holdout.ts";
import { makeHoldoutExamples } from "./jev.ts";

const DISAGREEMENT_LIMIT = 16;
const CONTROL_LIMIT_PER_LABEL = 4;
const TITLE_DATA_START = '<script type="application/json" id="titles">';
const TITLE_DATA_END = "</script>";
const usage = `Usage:
  npm run --silent eval:review-packet -- --fresh <titles.txt> [--exclude <dataset> ...]
  npm run --silent eval:review-packet -- --report <benchmark.json> [--report <another.json>] [--exclude <dataset>] <labels.json> [more-labels.json ...]`;

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function selectReviewTitles(prepared: Awaited<ReturnType<typeof prepareReviews>>, reports: readonly { name: string; data: unknown }[]) {
	const examples = makeHoldoutExamples(prepared.items);
	const ids = new Set(examples.map(({ id }) => id));
	const mismatches = new Set<string>();
	const unavailable = new Set<string>();
	for (const { name, data } of reports) {
		if (!isRecord(data) || !isRecord(data.sample) || data.sample.fingerprint !== prepared.sample.fingerprint) {
			throw new Error(`${name} does not match the supplied labels and exclusions.`);
		}
		if (!Array.isArray(data.batched) || !data.batched.length) throw new Error(`${name} has no batch runs.`);
		for (const run of [data.baseline, ...data.batched] as unknown[]) {
			if (!isRecord(run)) throw new Error(`${name} has an invalid scoring run.`);
			const [missing, falsePositive, falseNegative] = ["missingIds", "falsePositiveIds", "falseNegativeIds"].map((key) => {
				const list = run[key];
				if (!Array.isArray(list) || !list.every((id) => typeof id === "string" && ids.has(id))) {
					throw new Error(`${name} has an invalid ${key} list.`);
				}
				return new Set<string>(list);
			});
			for (const id of missing) unavailable.add(id);
			for (const id of [...falsePositive, ...falseNegative]) if (!missing.has(id)) mismatches.add(id);
		}
	}

	const ordered = examples.map((example) => ({
		...example, order: createHash("sha256").update(`${prepared.sample.fingerprint}/review/${example.id}`).digest("hex"),
	})).sort((a, b) => a.order.localeCompare(b.order));
	const disagreements = ordered.filter(({ id }) => mismatches.has(id)).slice(0, DISAGREEMENT_LIMIT);
	if (!disagreements.length) throw new Error("The supplied reports contain no scored disagreements.");
	const consensus = ordered.filter(({ id }) => !mismatches.has(id) && !unavailable.has(id));
	return [
		...disagreements,
		...consensus.filter(({ negative }) => negative).slice(0, CONTROL_LIMIT_PER_LABEL),
		...consensus.filter(({ negative }) => !negative).slice(0, CONTROL_LIMIT_PER_LABEL),
	].sort((a, b) => a.order.localeCompare(b.order)).map(({ title }) => title);
}

async function prepareFreshTitles(path: string, exclusionPaths: readonly string[] = []) {
	const [input, exclusions] = await Promise.all([
		readFile(path, "utf8"),
		Promise.all(exclusionPaths.map(readExclusionFile)),
	]);
	const excluded = new Set(exclusions.flatMap(({ identities }) => identities));
	const titles = new Map<string, string>();
	for (const [index, line] of input.split(/\r?\n/).entries()) {
		const title = line.trim();
		if (!title) continue;
		if (title.length > 500 || /[\u0000-\u001f\u007f]/u.test(title)) {
			throw new Error(`Expected one plain-text title of up to 500 characters on line ${index + 1}.`);
		}
		const identity = titleIdentity(title);
		if (!excluded.has(identity) && !titles.has(identity)) titles.set(identity, title);
	}
	if (!titles.size) throw new Error("No fresh titles remain after checking the input and exclusions.");
	return [...titles].map(([identity, title]) => ({
		title, order: createHash("sha256").update(identity).digest("hex"),
	})).sort((a, b) => a.order.localeCompare(b.order)).map(({ title }) => title);
}

const reviewScript = `
const titles = JSON.parse(document.getElementById('titles').textContent);
const titleIndexes = new Map(titles.map((title, index) => [title, index]));
const form = document.getElementById('review');
const download = document.getElementById('download');
const progress = document.getElementById('progress');
const load = document.getElementById('load-labels');
const loadStatus = document.getElementById('load-status');
const next = document.getElementById('next-title');

for (const [index, title] of titles.entries()) {
  const row = document.createElement('fieldset');
  const legend = document.createElement('legend');
  legend.textContent = title;
  row.append(legend);
  for (const [value, text] of [['keep', 'Keep'], ['flag', 'Flag'], ['', 'Skip']]) {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    radio.type = 'radio';
    radio.name = String(index);
    radio.value = value;
    radio.checked = value === '';
    label.append(radio, text);
    row.append(label);
  }
  form.append(row);
}

function reviewItems() {
  return Array.from(new FormData(form)).filter(([, label]) => label)
    .map(([index, label]) => ({ title: titles[Number(index)], label }));
}

function updateProgress() {
  const count = reviewItems().length;
  progress.textContent = count + ' of ' + titles.length + ' labeled';
  download.disabled = !count;
  next.disabled = count === titles.length;
}

function readSavedLabels(payload) {
  if (payload?.schema !== '${HOLDOUT_SCHEMA}' || !Array.isArray(payload.items) || !payload.items.length) {
    throw new Error('Choose a YouFilter labels JSON file with at least one label.');
  }
  const imported = new Map();
  for (const item of payload.items) {
    const index = titleIndexes.get(item?.title);
    if (index === undefined) throw new Error('This file contains titles outside this review packet.');
    if ((item.label !== 'keep' && item.label !== 'flag') || imported.has(index)) {
      throw new Error('This file contains invalid or duplicate labels.');
    }
    const existing = form.elements.namedItem(String(index)).value;
    if (existing && existing !== item.label) {
      throw new Error('The saved file conflicts with a label on this page. Download your current labels or open a fresh copy of the packet.');
    }
    imported.set(index, item.label);
  }
  return imported;
}

load.addEventListener('change', async () => {
  const file = load.files[0];
  if (!file) return;
  load.disabled = true;
  loadStatus.textContent = '';
  try {
    if (file.size > 4096 * (titles.length + 1)) throw new Error('The file is too large for this review packet.');
    let payload;
    try {
      payload = JSON.parse(await file.text());
    } catch {
      throw new Error('Choose a readable YouFilter labels JSON file.');
    }
    const imported = readSavedLabels(payload);
    for (const [index, label] of imported) form.elements.namedItem(String(index)).value = label;
    updateProgress();
    loadStatus.textContent = 'Loaded ' + imported.size + ' saved label' + (imported.size === 1 ? '.' : 's.');
  } catch (error) {
    loadStatus.textContent = error.message;
  } finally {
    load.value = '';
    load.disabled = false;
  }
});

form.addEventListener('change', updateProgress);
form.addEventListener('submit', event => event.preventDefault());
next.addEventListener('click', () => {
  const skipped = form.querySelector('input[value=""]:checked');
  if (!skipped) return;
  skipped.focus({ preventScroll: true });
  skipped.closest('fieldset').scrollIntoView({ block: 'center' });
});
download.addEventListener('click', () => {
  const payload = { schema: '${HOLDOUT_SCHEMA}', items: reviewItems() };
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = form.dataset.filename;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
updateProgress();
`;

export function readReviewPacketTitles(html: string): string[] {
	const openingTag = html.indexOf(TITLE_DATA_START);
	const start = openingTag + TITLE_DATA_START.length;
	const end = html.indexOf(TITLE_DATA_END, start);
	if (openingTag === -1 || end === -1) throw new Error("Expected a YouFilter review packet HTML file.");
	let data: unknown;
	try {
		data = JSON.parse(html.slice(start, end));
	} catch {
		throw new Error("The review packet's title data is invalid JSON.");
	}
	if (!Array.isArray(data) || !data.length
		|| !data.every((title) => typeof title === "string" && title.trim() && title.length <= 500)
		|| new Set(data.map(titleIdentity)).size !== data.length) {
		throw new Error("The review packet has invalid or repeated titles.");
	}
	return data;
}

export function renderReviewPacket(titles: readonly string[], kind: "holdout" | "second-review" = "second-review") {
	const scriptHash = createHash("sha256").update(reviewScript).digest("base64");
	const titleData = JSON.stringify(titles).replaceAll("<", "\\u003c");
	return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'">
  <title>YouFilter title review</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, sans-serif; }
    body { max-width: 46rem; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    h1 { font-size: 1.65rem; line-height: 1.2; }
    fieldset { border: 1px solid GrayText; border-radius: .4rem; margin: 0 0 1rem; padding: .4rem .65rem .65rem; }
    legend { padding: 0 .2rem; overflow-wrap: anywhere; font-weight: 600; }
    label { display: inline-flex; align-items: center; gap: .35rem; margin-right: 1rem; padding: .3rem 0; }
    button { font: inherit; padding: .45rem .75rem; }
    .review-controls { position: sticky; top: 0; padding: .65rem 0; margin: 0 0 .75rem; background: Canvas; border-bottom: 1px solid GrayText; }
    .review-controls p { margin: 0 0 .4rem; }
    .review-actions, .saved-labels { display: flex; align-items: center; flex-wrap: wrap; gap: .45rem; }
    .saved-labels label { margin-right: 0; }
    .saved-labels input { max-inline-size: 100%; }
    #load-status:empty { margin: 0; }
  </style>
</head>
<body>
  <main>
    <h1>YouFilter title review</h1>
    <p>Label from the title alone. Flag personal ridicule, pile-ons, or alarmist hooks. Keep ordinary reporting, reviews, games, and unclear titles. Use Skip if you want to leave a title unlabeled.</p>
    <p>Download your labels before closing this page. Reopen this packet and load your saved JSON to continue. The page reads the file locally.</p>
    <div class="saved-labels">
      <label for="load-labels">Load saved labels</label>
      <input type="file" id="load-labels" accept=".json,application/json">
    </div>
    <p id="load-status" role="status"></p>
    <div class="review-controls">
      <p id="progress" role="status"></p>
      <div class="review-actions">
        <button type="button" id="download" disabled>Download labels JSON</button>
        <button type="button" id="next-title">Go to first unlabeled title</button>
      </div>
    </div>
    <form id="review" aria-label="Titles to review" data-filename="youfilter-${kind}.json"></form>
  </main>
  ${TITLE_DATA_START}${titleData}${TITLE_DATA_END}
  <script>${reviewScript}</script>
</body>
</html>
`;
}

async function main() {
	const { values, positionals } = parseArgs({
		options: {
			fresh: { type: "string" },
			report: { type: "string", multiple: true },
			exclude: { type: "string", multiple: true },
		},
		allowPositionals: true,
	});
	if (values.fresh !== undefined) {
		if (!values.fresh || values.report || positionals.length) throw new Error(usage);
		const titles = await prepareFreshTitles(values.fresh, values.exclude);
		process.stdout.write(renderReviewPacket(titles, "holdout"));
		return;
	}
	if (!values.report?.length || !positionals.length) {
		throw new Error(usage);
	}
	const [prepared, reports] = await Promise.all([
		prepareReviews(positionals, values.exclude),
		Promise.all(values.report.map(async (path) => {
			const name = basename(path);
			try {
				return { name, data: JSON.parse(await readFile(path, "utf8")) as unknown };
			} catch {
				throw new Error(`Could not read benchmark report ${name}.`);
			}
		})),
	]);
	process.stdout.write(renderReviewPacket(selectReviewTitles(prepared, reports)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "Could not build a review packet.");
		process.exitCode = 1;
	});
}
