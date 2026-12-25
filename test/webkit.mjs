import test from "node:test";
import { webkit } from "playwright-core";
import { localizationBrowserSuite } from "./localization-browser.mjs";
import { resilienceBrowserSuite } from "./resilience-browser.mjs";
import { workspaceBrowserSuite } from "./workspace-browser.mjs";

// Run explicitly with pnpm test:webkit. Missing WebKit is a failure, not a skip.
test("WebKit desktop and iPhone-sized English/Chinese workflows", { timeout: 180000 }, async (t) => {
  await localizationBrowserSuite(t, webkit);
});

test("WebKit keeps work across reloads, recovers expired queries and offers export fallbacks", { timeout: 180000 }, async (t) => {
  await resilienceBrowserSuite(t, webkit);
});

test("the desktop workspace in WebKit", { timeout: 180000 }, async (t) => {
  await workspaceBrowserSuite(t, webkit);
});
