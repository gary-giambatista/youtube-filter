import { defineConfig } from "vite";
import webExtension from "vite-plugin-web-extension";

export default defineConfig(({ mode }) => {
	const mock = mode === "mock";
	return {
		build: { outDir: mock ? "dist-mock" : "dist" },
		plugins: [webExtension({
			scriptViteConfig: { define: { __YOUFILTER_MOCK__: mock } },
			transformManifest: (manifest) => mock
				? { ...manifest, name: "YouFilter.ai (local mock)" }
				: manifest,
		})],
	};
});
