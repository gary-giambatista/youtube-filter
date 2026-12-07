import { defineConfig } from "vite";
import webExtension from "vite-plugin-web-extension";
import { hostedPilotOrigin, LOCAL_PILOT_ORIGIN } from "./src/shared/pilot.ts";

export default defineConfig(({ mode }) => {
	const mock = mode === "mock";
	const hosted = mode === "pilot-hosted";
	const pilot = mode === "pilot" || hosted;
	const releaseReview = mode === "release-review";
	const automatic = pilot || releaseReview;
	const origin = hosted ? hostedPilotOrigin(process.env.YOUFILTER_PILOT_ORIGIN) : LOCAL_PILOT_ORIGIN;
	const { protocol, hostname } = new URL(origin);
	const define = {
		__YOUFILTER_MOCK__: mock,
		__YOUFILTER_PILOT__: pilot,
		__YOUFILTER_AUTOMATIC__: automatic,
		__YOUFILTER_PILOT_ORIGIN__: JSON.stringify(origin),
	};
	return {
		build: { outDir: mock || automatic ? `dist-${mode}` : (process.env.YOUFILTER_BUILD_DIR ?? "dist") },
		plugins: [webExtension({
			scriptViteConfig: { define },
			htmlViteConfig: {
				define,
				plugins: [{
					name: "youfilter-popup-build",
					transformIndexHtml: {
						order: "pre",
						handler(html) {
							return html
								.replace(/<!-- pilot:start -->([\s\S]*?)<!-- pilot:end -->/g, pilot ? "$1" : "")
								.replace(/<!-- automatic:start -->([\s\S]*?)<!-- automatic:end -->/g, automatic ? "$1" : "")
								.replace(/<!-- mock:start -->([\s\S]*?)<!-- mock:end -->/g, mock ? "$1" : "")
								.replace(/<!-- offline:start -->([\s\S]*?)<!-- offline:end -->/g, mock || automatic ? "" : "$1");
						},
					},
				}],
			},
			transformManifest: (manifest) => {
				if (mock) return { ...manifest, name: "YouFilter.ai (local mock)" };
				if (automatic) {
					return {
						...manifest,
						name: releaseReview ? "YouFilter.ai (local release review)" : `YouFilter.ai (${hosted ? "hosted" : "local"} scoring pilot)`,
						host_permissions: [`${protocol}//${hostname}/*`],
					};
				}
				return { ...manifest, description: "Hide Shorts on YouTube home and watch recommendations." };
			},
		})],
	};
});
