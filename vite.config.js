import { defineConfig } from "vite";
import webExtension from "vite-plugin-web-extension";
import { PILOT_HOST } from "./src/shared/pilot.ts";

export default defineConfig(({ mode }) => {
	const mock = mode === "mock";
	const pilot = mode === "pilot";
	const define = { __YOUFILTER_MOCK__: mock, __YOUFILTER_PILOT__: pilot };
	return {
		build: { outDir: pilot ? "dist-pilot" : mock ? "dist-mock" : "dist" },
		plugins: [webExtension({
			scriptViteConfig: { define },
			htmlViteConfig: { define },
			transformManifest: (manifest) => {
				if (mock) return { ...manifest, name: "YouFilter.ai (local mock)" };
				if (pilot) return { ...manifest, name: "YouFilter.ai (local scoring pilot)", host_permissions: [`${PILOT_HOST}/*`] };
				return manifest;
			},
		})],
	};
});
