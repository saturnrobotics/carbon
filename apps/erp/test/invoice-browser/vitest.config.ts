// SPDX-License-Identifier: AGPL-3.0-only
// Carbon (github.com/crbnos/carbon). Modified or adapted versions of this file,
// including ports, remain AGPLv3; serving them over a network requires releasing their source.

import path from "node:path";
import { datasetAssets, linguiWithoutIdQuery } from "@carbon/dev/vite";
import { lingui } from "@lingui/vite-plugin";
import { defineConfig } from "vitest/config";
export default defineConfig({
	// The app's own Lingui transform (`carbon()` in vite.config.ts).
	plugins: [
		datasetAssets(),
		linguiWithoutIdQuery(lingui({ macroTransform: true })),
	],
	resolve: {
		tsconfigPaths: true,
		alias: { canvas: path.resolve("app/ssr-shims/canvas-stub.cjs") },
	},
	test: {
		include: ["test/invoice-browser/fixture.integration.test.ts"],
		testTimeout: 60000,
		hookTimeout: 60000,
		fileParallelism: false,
	},
});
