import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { hostedScoringOrigin } from "../src/shared/pilot.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const { values: { version, "public-scoring-origin": requestedOrigin } } = parseArgs({
	options: { version: { type: "string" }, "public-scoring-origin": { type: "string" } },
});
const origin = requestedOrigin === undefined ? undefined : hostedScoringOrigin(requestedOrigin, "YOUFILTER_PUBLIC_ORIGIN");
const source = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
const parts = version?.split(".") ?? [];
if (parts.length < 1 || parts.length > 4 || parts.some((part) => !/^(0|[1-9]\d{0,4})$/.test(part) || Number(part) > 65535)) {
	throw new Error("Pass a Chrome extension version with --version, for example --version 0.3.");
}
const previous = source.version.split(".");
const difference = Array.from({ length: 4 }, (_, i) => Number(parts[i] ?? 0) - Number(previous[i] ?? 0))
	.find((value) => value !== 0) ?? 0;
if (difference <= 0) throw new Error(`Package version must be newer than ${source.version}.`);

const scratch = await mkdtemp(join(tmpdir(), "youfilter-package-"));
try {
	const build = join(scratch, "dist");
	// The extension plugin's nested builds read the config separately from the Vite CLI.
	const { stdout } = await run("npm", ["run", "build", "--", "--mode", origin ? "release" : "production"], {
		cwd: root,
		env: { ...process.env, YOUFILTER_BUILD_DIR: build, ...(origin && { YOUFILTER_PUBLIC_ORIGIN: origin }) },
	});
	process.stdout.write(stdout);
	const manifestPath = join(build, "manifest.json");
	const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
	const popup = await readFile(join(build, manifest.action.default_popup), "utf8");
	const hostPermissions = manifest.host_permissions ?? [];
	const expectedHosts = origin ? [`${origin}/*`] : [];
	if (manifest.name !== source.name || JSON.stringify(hostPermissions) !== JSON.stringify(expectedHosts)
		|| manifest.optional_host_permissions?.length || !popup.includes('id="shorts-filter"')
		|| popup.includes('id="pilot-auto-toggle"') !== !!origin || /id="pilot-(?:tools|token|access)"/.test(popup)) {
		throw new Error("The package does not match the selected public extension build.");
	}
	manifest.version = version;
	await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	const name = `youfilter-${version}.zip`;
	const archive = join(scratch, name);
	await run("zip", ["-q", "-r", "-X", archive, "."], { cwd: build });
	const output = join(root, "output");
	await mkdir(output, { recursive: true });
	await copyFile(archive, join(output, name), constants.COPYFILE_EXCL);
	console.log(`Created output/${name}`);
} finally {
	await rm(scratch, { recursive: true, force: true });
}
