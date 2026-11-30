import test from "node:test";
import { chromium } from "playwright-core";
import { resilienceBrowserSuite } from "./resilience-browser.mjs";

test("saved work, expired queries, failures and export fallbacks in Chromium", { timeout: 180000 }, async (t) => {
  await resilienceBrowserSuite(t, chromium);
});
