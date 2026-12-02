export function downloadJson(filename: string, data: unknown) {
	const content = JSON.stringify(data, null, 2) + "\n";
	const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
	const link = document.createElement("a");
	link.href = url;
	link.download = filename;
	link.hidden = true;
	document.body.append(link);
	try {
		link.click();
	} finally {
		link.remove();
		setTimeout(() => URL.revokeObjectURL(url), 1_000);
	}
}
