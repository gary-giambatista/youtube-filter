import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { titleIdentity, type HoldoutItem, type HoldoutLabel } from "../src/shared/holdout.ts";
import { readReviewFile } from "./holdout.ts";
import { readReviewPacketTitles } from "./reviewPacket.ts";

export function compareReviews(reference: readonly HoldoutItem[], review: readonly HoldoutItem[], packetTitles?: readonly string[]) {
	const referenceByTitle = new Map(reference.map((item) => [titleIdentity(item.title), item]));
	const reviewByTitle = new Map(review.map((item) => [titleIdentity(item.title), item.label]));
	const assigned = packetTitles ? packetTitles.map((title) => {
		const item = referenceByTitle.get(titleIdentity(title));
		if (!item) throw new Error("The supplied packet contains a title absent from the reference labels.");
		return item;
	}) : reference;

	const transitions = { keep: { keep: 0, flag: 0 }, flag: { keep: 0, flag: 0 } };
	const disagreements: { title: string; reference: HoldoutLabel; review: HoldoutLabel }[] = [];
	let compared = 0;
	for (const { title, label } of assigned) {
		const decision = reviewByTitle.get(titleIdentity(title));
		if (!decision) continue;
		compared++;
		transitions[label][decision]++;
		if (decision !== label) disagreements.push({ title, reference: label, review: decision });
	}
	const agreed = compared - disagreements.length;
	return {
		counts: {
			assigned: assigned.length,
			compared,
			unreviewed: assigned.length - compared,
			outsideAssignment: review.length - compared,
			agreed,
			disagreed: disagreements.length,
		},
		agreementRate: compared ? agreed / compared : null,
		transitions,
		disagreements,
	};
}

async function main() {
	const { values, positionals } = parseArgs({
		options: { packet: { type: "string" } },
		allowPositionals: true,
	});
	if (positionals.length !== 2) {
		throw new Error("Usage: npm run eval:compare-reviews -- [--packet <review.html>] <reference.json> <second-review.json>");
	}
	const [reference, review, packet] = await Promise.all([
		readReviewFile(positionals[0]),
		readReviewFile(positionals[1]),
		values.packet ? readFile(values.packet, "utf8").then(readReviewPacketTitles) : undefined,
	]);
	const report = compareReviews(reference.items, review.items, packet);
	console.log(JSON.stringify({
		sources: {
			reference: reference.name,
			review: review.name,
			...(values.packet && { packet: basename(values.packet) }),
		},
		...report,
	}, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	void main().catch((error: unknown) => {
		console.error(error instanceof Error ? error.message : "Could not compare reviews.");
		process.exitCode = 1;
	});
}
