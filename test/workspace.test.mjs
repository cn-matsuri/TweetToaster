import test from "node:test";
import { chromium } from "playwright-core";
import { workspaceBrowserSuite } from "./workspace-browser.mjs";

test("the desktop workspace in Chromium", { timeout: 180000 }, async (t) => {
  await workspaceBrowserSuite(t, chromium);
});
