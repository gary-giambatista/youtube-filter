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
const form = document.getElementById('review');
const download = document.getElementById('download');
const progress = document.getElementById('progress');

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
}

form.addEventListener('change', updateProgress);
form.addEventListener('submit', event => event.preventDefault());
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
  </style>
</head>
<body>
  <main>
    <h1>YouFilter title review</h1>
    <p>Label from the title alone. Flag personal ridicule, pile-ons, or alarmist hooks. Keep ordinary reporting, reviews, games, and unclear titles. Use Skip if you want to leave a title unlabeled.</p>
    <p>Download your labels before closing this page.</p>
    <form id="review" aria-label="Titles to review" data-filename="youfilter-${kind}.json"></form>
    <p id="progress" role="status"></p>
    <button type="button" id="download" disabled>Download labels JSON</button>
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
