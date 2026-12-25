import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { devices } from "playwright-core";
import { createTweetToasterServer } from "../src/app.mjs";
import { MemoryJobQueue } from "../src/jobs.mjs";
import { BotRenderer } from "../src/renderer.mjs";
import { normalizedConversation } from "./fixtures.mjs";

const chromePath = process.env.CHROMIUM_PATH || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
const LINK = "https://x.com/minatoaqua/status/1383771374183878658";

// A post with twenty replies: long enough that nothing below the list could be
// reached by accident.
function longConversation() {
  const conversation = normalizedConversation();
  const reply = conversation.tweets[1];
  conversation.tweets = [
    { ...conversation.tweets[0], text: "トラブル続きですがはじまりました！\n".repeat(12).trim() },
    ...Array.from({ length: 20 }, (_, index) => ({
      ...structuredClone(reply), id: String(BigInt(reply.id) + BigInt(index)), text: `お疲れさまでした！ ${index + 1}`,
      author: { ...reply.author, screenName: `fan_${index + 1}` }
    }))
  ];
  return conversation;
}

// How the desktop workspace behaves. The same expectations hold in Chromium
// and WebKit; pictures are still drawn by Chromium, as in production.
export async function workspaceBrowserSuite(t, browserType) {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), `tweet-toaster-${browserType.name()}-workspace-`));
  const jobs = new MemoryJobQueue();
  const rendered = [];
  const queries = [];
  let holdQuery;
  let holdRender;
  let renderer;
  const server = createTweetToasterServer({
    provider: { fetchTweet: async (input, { signal } = {}) => {
      queries.push(input);
      if (input === "failure") throw Object.assign(new Error("x"), { status: 503, code: "PROVIDER_UNAVAILABLE" });
      if (input === "slow") await new Promise((resolve, reject) => {
        holdQuery = resolve;
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
      const conversation = longConversation();
      if (input === "photo") conversation.tweets[0].media = [{ type: "photo", url: "https://pbs.twimg.com/media/late.jpg", alt: "" }];
      return conversation;
    } },
    jobs,
    renderBot: async (payload, options) => { rendered.push(payload); await holdRender; return renderer.render(payload, options); },
    cacheDir
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  renderer = new BotRenderer({ origin, cacheDir, executablePath: chromePath });
  const errors = [];
  let browser;
  const open = async ({ width = 1440, height = 900, phone = false, query = "" } = {}) => {
    const page = await browser.newPage({ ...(phone ? devices["iPhone 13"] : {}), viewport: { width, height }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${origin}/${query}`, { waitUntil: "networkidle" });
    await page.locator("#logo-select option[value='none']").waitFor({ state: "attached" });
    return page;
  };
  const load = async (page, link = LINK) => {
    await page.locator("#tweet-url").fill(link);
    await page.locator("#tweet-url").press("Enter");
    await page.locator("#translation-panel").waitFor({ state: "visible" });
    await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
  };
  const field = (page, index) => page.locator("#translation-list textarea").nth(index);
  const box = (page, index) => page.locator("#translation-list input[type=checkbox]").nth(index);
  const ticked = (page) => page.locator("#translation-list input[type=checkbox]").evaluateAll((nodes) => nodes.flatMap((node, index) => node.checked ? [index] : []));
  const focusedField = (page) => page.evaluate(() => document.activeElement?.dataset?.index ?? null);
  // Scrolling is animated; ask until it has settled or time is up.
  const eventually = async (page, check, argument, explanation) => {
    for (let attempt = 0; ; attempt += 1) {
      if (await page.evaluate(check, argument)) return;
      assert.ok(attempt < 60, explanation); // About three seconds.
      await page.waitForTimeout(50);
    }
  };
  const translationInView = (text) => {
    const view = document.querySelector(".preview-scroll").getBoundingClientRect();
    const block = [...document.querySelectorAll("#capture .translation-block")].find((node) => node.textContent.includes(text));
    const place = block?.getBoundingClientRect();
    return Boolean(place) && place.top >= view.top && place.bottom <= view.bottom;
  };

  try {
    browser = await browserType.launch({ headless: true, ...(browserType.name() === "chromium" ? { executablePath: chromePath } : {}) });

    await t.test("signature, size and download stay in reach at every desktop width, and the panes line up", async () => {
      const page = await open();
      try {
        await load(page);
        for (const [width, height] of [[960, 800], [1100, 720], [1200, 760], [1280, 800], [1440, 900], [1920, 1080]]) {
          await page.setViewportSize({ width, height });
          // Two panes below laptop width need a mouse; a touch screen gets the phone layout.
          if (width < 1100 && !(await page.evaluate(() => matchMedia("(pointer: fine)").matches))) continue;
          // The picture is scaled a frame or more after the window has changed.
          await eventually(page, (full) => {
            const card = document.querySelector("#capture").getBoundingClientRect();
            const view = document.querySelector(".preview-scroll").getBoundingClientRect();
            return card.left >= view.left && card.right <= view.right && (!full || Math.abs(card.width - 640) < 1);
          }, width >= 1280, `the picture must fit its pane${width >= 1280 ? " at full size" : ""} at ${width}px`);
          const layout = await page.evaluate(() => {
            const rect = (selector) => { const { left, top, right, bottom } = document.querySelector(selector).getBoundingClientRect(); return { left, top, right, bottom }; };
            const root = document.documentElement;
            return {
              controls: Object.fromEntries(["#logo-select", "#font-size-select", "#manage-assets", "#download-button", "#tweet-url", "#select-all"].map((selector) => [selector, rect(selector)])),
              bars: [".query-row", ".preview-toolbar", ...(innerWidth >= 1200 ? [".style-title"] : [])].map((selector) => rect(selector).bottom),
              overflow: [root.scrollWidth - root.clientWidth, root.scrollHeight - root.clientHeight]
            };
          });
          for (const [selector, place] of Object.entries(layout.controls)) {
            assert.ok(place.top >= 0 && place.bottom <= height && place.left >= 0 && place.right <= width, `${selector} needs scrolling at ${width}px: ${JSON.stringify(place)}`);
          }
          assert.ok(Math.max(...layout.bars) - Math.min(...layout.bars) < 1, `the first bars must end on one line at ${width}px: ${layout.bars}`);
          assert.ok(layout.overflow.every((amount) => amount <= 1), `the window itself must not scroll at ${width}px: ${layout.overflow}`);
        }
        // Exactly one layout applies at any size, and the script knows which.
        for (const [width, height] of [[880, 800], [899, 700], [900, 700], [900, 599], [1099, 600], [1100, 599], [1100, 600], [1199, 599], [1200, 400], [1200, 900]]) {
          await page.setViewportSize({ width, height });
          await page.waitForTimeout(30);
          const active = await page.evaluate(() => ({
            tabs: getComputedStyle(document.querySelector(".view-switch")).display !== "none",
            panes: getComputedStyle(document.querySelector(".app-shell")).display === "grid",
            postsHeight: document.querySelector("#translation-list").getBoundingClientRect().height
          }));
          assert.notEqual(active.tabs, active.panes, `one layout, not both or neither, at ${width}x${height}`);
          if (width === 880 || height < 600 && width < 1200) assert.equal(active.tabs, true, `${width}x${height} has no room for panes`);
          if (active.panes) assert.ok(active.postsHeight > 100, `the posts must not be squeezed out at ${width}x${height}: ${active.postsHeight}px`);
        }
        const [style, script] = await Promise.all(["index.css", "api3.js"].map((name) => readFile(path.resolve("Matsuri_translation/frontend", name), "utf8")));
        const condition = script.match(/mobileLayout = window\.matchMedia\("([^"]+)"\)/)[1];
        assert.ok(style.includes(`@media ${condition} {`), "index.css and api3.js must switch layouts at the same sizes");
      } finally { await page.close(); }
    });

    await t.test("a post that is left out is one click from being translated, and keeps what was written for it", async () => {
      const page = await open();
      try {
        await load(page);
        assert.deepEqual(await ticked(page), [0]);
        assert.equal(await page.locator("#tweet-count").textContent(), "已选 1 / 21");
        assert.equal(await page.locator("#translation-list textarea:visible").count(), 1, "no form fields for posts that are not in the picture");
        await page.locator(".translation-item").nth(3).locator(".original").click();
        assert.deepEqual(await ticked(page), [0, 3]);
        assert.equal(await focusedField(page), "3", "the click leads straight to typing");
        await page.keyboard.type("辛苦啦");
        assert.equal(await page.locator("#tweet-count").textContent(), "已选 2 / 21");
        // Clicking the text of a post that is in keeps it in: it may be copied.
        await page.locator(".translation-item").nth(3).locator(".original").click();
        assert.deepEqual(await ticked(page), [0, 3]);
        await box(page, 3).uncheck();
        assert.equal(await page.locator(".translation-item").nth(3).locator(".kept-translation").innerText(), "译文：辛苦啦");
        assert.doesNotMatch(await page.locator("#capture").innerText(), /辛苦啦/);
        await box(page, 3).check();
        assert.equal(await field(page, 3).inputValue(), "辛苦啦");
        assert.match(await page.locator("#capture").innerText(), /辛苦啦/);
        // Selecting text in a post that is left out is not a click on it.
        const text = await page.locator(".translation-item").nth(5).locator(".original").boundingBox();
        await page.mouse.move(text.x + 2, text.y + text.height / 2);
        await page.mouse.down();
        await page.mouse.move(text.x + 80, text.y + text.height / 2, { steps: 4 });
        await page.mouse.up();
        assert.notEqual(await page.evaluate(() => getSelection().toString()), "");
        assert.deepEqual(await ticked(page), [0, 3]);
      } finally { await page.close(); }
    });

    await t.test("the picture follows the post being translated, and a click in it leads back to the field", async () => {
      const page = await open({ height: 700 });
      try {
        await load(page);
        assert.equal(await page.locator(".preview-scroll").evaluate((node) => node.scrollTop), 0, "a new picture is shown from its top");
        await page.locator("#select-all").click();
        await field(page, 14).fill("第十四条的译文");
        await eventually(page, translationInView, "第十四条的译文", "the translation being typed must be visible in the picture");
        await field(page, 0).fill("第一条的译文");
        await eventually(page, translationInView, "第一条的译文", "moving to another post must move the picture");
        await page.locator(".preview-scroll").evaluate((node) => { node.scrollTop = node.scrollHeight; });
        await page.locator("#font-size-select").selectOption("30");
        await eventually(page, translationInView, "第一条的译文", "a change of size must be seen on the translation being worked on");
        await page.locator("#capture .tweet-card").nth(1).click();
        assert.equal(await focusedField(page), "1");
        const inList = await field(page, 1).evaluate((node) => { const place = node.getBoundingClientRect(); const list = document.querySelector("#translation-list").getBoundingClientRect(); return place.top >= list.top && place.bottom <= list.bottom; });
        assert.equal(inList, true, "the field must be scrolled into the list");
        // The whole picture at a glance, for a post and its translation.
        await page.locator("#select-none").click();
        await box(page, 0).check();
        await page.locator("#preview-zoom").selectOption("page");
        for (const all of [true, false]) {
          await page.locator(all ? "#select-all" : "#recommended-selection").click();
          await eventually(page, () => {
            const card = document.querySelector("#capture").getBoundingClientRect();
            const view = document.querySelector(".preview-scroll").getBoundingClientRect();
            return card.top >= view.top && card.bottom <= view.bottom;
          }, null, `“show the whole picture” must do so for ${all ? "every post" : "one post"}`);
        }
        await eventually(page, () => {
          const card = document.querySelector("#capture").getBoundingClientRect();
          const view = document.querySelector(".preview-scroll").getBoundingClientRect();
          return card.top >= view.top && card.bottom <= view.bottom && document.querySelector("#capture").offsetWidth === 640;
        }, null, "the whole picture must fit without changing its layout");
      } finally { await page.close(); }
    });

    await t.test("a photo that arrives late does not push the translation out of view, but scrolling away is respected", async () => {
      const page = await open({ height: 700 });
      try {
        let release;
        const arriving = new Promise((resolve) => { release = resolve; });
        await page.route("**/api/media?*", async (route) => {
          if (route.request().url().includes("late")) await arriving;
          await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"><rect width="600" height="900" fill="#89c"/></svg>' });
        });
        const imagesReady = () => page.waitForFunction(() => [...document.querySelectorAll("#capture img")].every((image) => image.complete && image.naturalWidth));
        await load(page, "photo");
        await page.keyboard.type("照片还没到");
        await eventually(page, translationInView, "照片还没到", "the translation must be visible before the photo is there");
        const height = await page.locator("#capture").evaluate((node) => node.offsetHeight);
        release();
        await imagesReady();
        assert.ok(await page.locator("#capture").evaluate((node) => node.offsetHeight) > height + 200, "this case needs a photo that moves the text");
        await eventually(page, translationInView, "照片还没到", "the picture must stay with the translation while its photos arrive");

        // Someone who scrolls the picture is reading it: nothing may pull it away.
        await page.locator(".preview-scroll").hover();
        await page.mouse.wheel(0, -5000);
        await eventually(page, () => document.querySelector(".preview-scroll").scrollTop === 0, null, "the wheel must reach the top");
        await page.locator("#show-counts").uncheck(); // Draws the picture, and its images, again.
        await imagesReady();
        await page.waitForTimeout(400);
        assert.equal(await page.locator(".preview-scroll").evaluate((node) => node.scrollTop), 0);
      } finally { await page.close(); }
    });

    await t.test("the library shows legible signatures, the one in use first, and reports problems where it is open", async () => {
      const page = await open();
      try {
        await page.locator("#manage-assets").click();
        const cards = page.locator("#builtin-assets-grid .asset-card");
        assert.equal(await cards.count(), 49);
        assert.equal(await cards.first().getAttribute("data-choice"), "builtin:matsuri");
        assert.match(await cards.first().innerText(), /使用中/);
        assert.deepEqual(await page.locator("#builtin-assets-grid .pin-button").evaluateAll((nodes) => nodes.slice(0, 5).map((node) => node.getAttribute("aria-pressed"))), ["true", "true", "true", "true", "false"], "favorites follow the one in use");
        await page.waitForFunction(() => document.querySelector("#builtin-assets-grid img")?.naturalWidth > 0);
        const scale = await cards.first().locator("img").evaluate((image) => image.getBoundingClientRect().width / image.naturalWidth);
        assert.ok(scale > .6, `the artwork must be readable, not shown at ${Math.round(scale * 100)}%`);

        // The field that is being typed into does not move, and has the focus.
        assert.equal(await page.evaluate(() => document.activeElement.id), "asset-search");
        const before = (await page.locator("#asset-search").boundingBox()).y;
        await page.keyboard.type("no-such-signature");
        assert.equal((await page.locator("#asset-search").boundingBox()).y, before);
        await page.locator("#asset-search").fill("");

        // Starring keeps the keyboard where it was, and the card where it was.
        const seventh = await cards.nth(6).getAttribute("data-choice");
        await cards.nth(6).locator(".pin-button").focus();
        await page.keyboard.press("Enter");
        assert.equal(await cards.nth(6).getAttribute("data-choice"), seventh);
        assert.deepEqual(await page.evaluate(() => [document.activeElement.closest(".asset-card")?.dataset.choice, document.activeElement.getAttribute("aria-pressed")]), [seventh, "true"]);

        await page.locator("#custom-logo").setInputFiles({ name: "clip.gif", mimeType: "image/gif", buffer: Buffer.from("GIF89a") });
        await page.locator("#asset-library #status.error").waitFor({ state: "visible" });
        assert.match(await page.locator("#status").innerText(), /PNG、JPEG 或 WebP/);

        // One click anywhere on a card uses it and returns to the picture.
        const third = await cards.nth(2).getAttribute("data-choice");
        await cards.nth(2).locator("img").click();
        await page.locator("#asset-library").waitFor({ state: "hidden" });
        assert.equal(await page.locator("#logo-select").inputValue(), third);
        await page.locator("#manage-assets").click();
        await page.mouse.click(20, 400); // Beside the library.
        await page.locator("#asset-library").waitFor({ state: "hidden" });

        // The bundled template without artwork says so instead of looking broken.
        await page.locator("#manage-assets").click();
        await page.locator("#asset-search").fill("English Translation");
        await page.waitForFunction(() => /无图案/.test(document.querySelector("#builtin-assets-grid .asset-preview")?.textContent || ""));
      } finally { await page.close(); }
    });

    await t.test("half-typed HTML leaves the picture alone, and leaving custom HTML returns to the previous signature", async () => {
      const page = await open();
      try {
        await load(page);
        await field(page, 0).fill("译文不能消失");
        await page.locator("#logo-select").selectOption("builtin:suisei");
        await page.locator(".template-details summary").click();
        assert.equal(await page.locator("#clear-template").isDisabled(), true, "there is no custom HTML to leave yet");
        const input = page.locator("#template-input");
        await input.fill("<div>我们的模板 {T");
        assert.match(await page.locator("#capture").innerText(), /译文不能消失/);
        assert.equal(await page.locator("#logo-select").inputValue(), "builtin:suisei");
        assert.equal(await page.locator("#template-hint").isVisible(), true);
        await input.fill("<div>我们的模板 {T}</div>");
        assert.equal(await page.locator("#template-hint").isVisible(), false);
        assert.equal(await page.locator("#logo-select").inputValue(), "draft");
        assert.match(await page.locator("#capture").innerText(), /我们的模板 译文不能消失/);
        await page.locator("#clear-template").click();
        await page.waitForFunction(() => document.querySelector("#logo-select").value === "builtin:suisei");
        assert.doesNotMatch(await page.locator("#capture").innerText(), /我们的模板/);

        // The same holds when the page is reloaded with the draft half finished.
        await input.fill("<div>我们的模板 {T}</div>");
        await input.fill("<div>我们的模板</div>");
        // The draft is stored shortly after typing stops: wait for that, not for a fixed time.
        for (let attempt = 0; !(await page.evaluate(() => new Promise((resolve) => {
          const opening = indexedDB.open("tweetToasterAssets", 1);
          opening.onerror = () => resolve(false);
          opening.onsuccess = () => {
            const reading = opening.result.transaction("assets", "readonly").objectStore("assets").get("advanced-template-draft");
            reading.onerror = () => { opening.result.close(); resolve(false); };
            reading.onsuccess = () => { opening.result.close(); resolve(reading.result?.html === "<div>我们的模板</div>"); };
          };
        }))); attempt += 1) {
          assert.ok(attempt < 100, "the draft was never stored");
          await page.waitForTimeout(50);
        }
        await page.reload({ waitUntil: "networkidle" });
        await field(page, 0).waitFor();
        await page.waitForFunction(() => document.querySelector("#logo-select").value === "builtin:suisei");
        assert.equal(await input.inputValue(), "<div>我们的模板</div>", "the unfinished draft is still there to be finished");
        assert.match(await page.locator("#capture").innerText(), /译文不能消失/);

        // A signature that cannot be loaded leaves menu and picture in agreement.
        await page.route("**/templates/shion.txt", (route) => route.abort());
        await page.locator("#logo-select").selectOption("builtin:shion");
        await page.locator("#style-status #status.error").waitFor({ state: "visible" });
        assert.equal(await page.locator("#logo-select").inputValue(), "builtin:suisei");
        const artwork = () => page.locator("#capture .translation-block img").first().getAttribute("src");
        const before = await artwork();
        await page.unroute("**/templates/shion.txt");
        await page.locator("#logo-select").selectOption("builtin:shion");
        await page.waitForFunction((src) => document.querySelector("#capture .translation-block img")?.getAttribute("src") !== src, before);
        assert.equal(await page.locator("#logo-select").inputValue(), "builtin:shion");
        assert.equal(await page.locator("#status").isVisible(), false, "the problem is over, and so is its message");
      } finally { await page.close(); }
    });

    await t.test("starting over and deleting can be undone, and picks survive a reload and a repeated query", async () => {
      const page = await open();
      try {
        await load(page);
        for (const index of [2, 4, 6]) await box(page, index).check();
        await box(page, 0).uncheck();
        await field(page, 2).fill("只写了一条");
        await page.locator("#tweet-url").press("Enter");
        await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        assert.deepEqual(await ticked(page), [2, 4, 6], "reading the same posts again is not starting over");
        // It does not disturb someone who is typing, either.
        await page.locator("#tweet-url").press("Enter");
        await field(page, 4).focus();
        await page.keyboard.type("打到一半");
        await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        assert.equal(await focusedField(page), "4");
        await page.keyboard.type("继续");
        assert.equal(await field(page, 4).inputValue(), "打到一半继续");
        await field(page, 4).fill("");
        await page.reload({ waitUntil: "networkidle" });
        await field(page, 2).waitFor();
        assert.deepEqual(await ticked(page), [2, 4, 6]);

        await page.locator("#reset-button").click();
        assert.equal(await page.locator("#translation-panel").isVisible(), false);
        assert.equal(new URL(page.url()).searchParams.has("tweet"), false);
        await page.locator("#status .status-action").click();
        assert.deepEqual(await ticked(page), [2, 4, 6]);
        assert.equal(await field(page, 2).inputValue(), "只写了一条");
        assert.equal(await page.locator("#tweet-url").inputValue(), LINK);
        assert.equal(new URL(page.url()).searchParams.get("tweet"), LINK);

        const logo = await readFile(path.resolve("Matsuri_translation/frontend/img/brand-logo.png"));
        await page.locator("#custom-logo").setInputFiles({ name: "我的组标.png", mimeType: "image/png", buffer: logo });
        await page.locator("#logo-select option", { hasText: "我的组标" }).waitFor({ state: "attached" });
        const mine = await page.locator("#logo-select").inputValue();
        await page.locator("#manage-assets").click();
        await page.locator("#my-assets-grid .remove-button").click();
        await page.waitForFunction(() => document.querySelector("#logo-select").value === "none");
        assert.match(await page.locator("#asset-library #status").innerText(), /已删除“我的组标”。/, "no other group's signature takes its place");
        await page.locator("#status .status-action").dblclick();
        await page.waitForFunction((value) => document.querySelector("#logo-select").value === value, mine);
        assert.equal(await page.locator("#my-assets-grid .asset-card").count(), 1, "an impatient double click restores it once");
        await page.reload({ waitUntil: "networkidle" });
        await page.waitForFunction((value) => document.querySelector("#logo-select").value === value, mine);
      } finally { await page.close(); }
    });

    await t.test("link, translation and download work from the keyboard, and a wrong link can be corrected at once", async () => {
      const page = await open();
      try {
        assert.equal(await page.evaluate(() => document.activeElement.id), "tweet-url");
        await page.keyboard.type("slow");
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        assert.match(await page.locator("#capture").innerText(), /正在查询推文/);
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        assert.match(await page.locator("#capture").innerText(), /暂无预览/);
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        // Going on to something else while waiting: the result must not take the cursor along.
        await page.locator("#font-size-select").focus();
        holdQuery();
        await page.locator("#translation-panel").waitFor({ state: "visible" });
        assert.equal(await page.evaluate(() => document.activeElement.id), "font-size-select");
        // Nor out of the next link, if that is what is being typed.
        await page.locator("#tweet-url").fill("slow");
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        await page.locator("#tweet-url").fill("minato");
        holdQuery();
        await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        await page.keyboard.type("aqua");
        assert.equal(await page.locator("#tweet-url").inputValue(), "minatoaqua");
        await page.locator("#tweet-url").fill("slow");
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector("#tweet-form").hasAttribute("aria-busy"));
        await load(page);
        assert.equal(queries.at(-1), LINK, "Enter replaces the query that is still running");
        holdQuery();
        assert.equal(await focusedField(page), "0", "ready to type the translation");
        await page.keyboard.type("键盘完成");
        await page.evaluate(() => { window.saveAs = async (blob) => { window.__png = new DataView(await blob.arrayBuffer()).getUint32(16); }; });
        const shortcut = await page.evaluate(() => /Mac/.test(navigator.platform)) ? "Meta+s" : "Control+s";
        await page.keyboard.press(shortcut);
        await page.locator("#export-result").waitFor({ state: "visible", timeout: 45000 });
        assert.equal(await page.evaluate(() => window.__png), 1280);
        assert.match(await page.locator("#export-details").textContent(), /^1280 × \d+ px · [\d.]+ [KM]B$/);
        assert.equal(rendered.at(-1).selection[0].translation, "键盘完成");
        assert.equal(await focusedField(page), "0", "exporting must not take the cursor out of the text");

        // What was typed while the server was drawing is not in the file, and that is said.
        let release;
        holdRender = new Promise((resolve) => { release = resolve; });
        await page.locator("#download-button").click();
        await page.waitForFunction(() => document.querySelector("#download-button").getAttribute("aria-busy") === "true");
        assert.equal(await page.locator("#status").isVisible(), false, "one message, beside the button, not two");
        await field(page, 0).fill("改过的译文");
        release();
        holdRender = undefined;
        await page.locator("#export-result").waitFor({ state: "visible", timeout: 45000 });
        assert.match(await page.locator("#export-done").textContent(), /不含之后的修改/);

        // The next link replaces the old one instead of being spliced into it.
        await page.locator("#tweet-url").click();
        await page.keyboard.type("failure");
        assert.equal(await page.locator("#tweet-url").inputValue(), "failure");
        await page.keyboard.press("Enter");
        await page.locator("#status.error").waitFor({ state: "visible" });
        assert.match(await page.locator("#status").innerText(), /暂时查询不到推文.*仍是上一次的结果/);
        assert.equal(await field(page, 0).inputValue(), "改过的译文");
      } finally { await page.close(); }
    });

    await t.test("nothing written is lost to a second tab or to an export that has to read the posts again", async () => {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-CN", timezoneId: "Asia/Shanghai" });
      try {
        const [page, second] = [await context.newPage(), await context.newPage()];
        for (const tab of [page, second]) {
          tab.setDefaultTimeout(15000);
          tab.on("pageerror", (error) => errors.push(error.message));
          await tab.goto(origin, { waitUntil: "networkidle" });
        }
        await load(page);
        await load(second);
        await field(page, 0).fill("第一个标签页写的");
        await page.waitForFunction(() => (localStorage.getItem("tweetToaster.translations.v1") || "").includes("第一个标签页写的"));
        await box(second, 1).check();
        await field(second, 1).fill("第二个标签页写的");
        await second.waitForFunction(() => (localStorage.getItem("tweetToaster.translations.v1") || "").includes("第二个标签页写的"));
        await page.reload({ waitUntil: "networkidle" });
        await field(page, 0).waitFor();
        assert.deepEqual([await field(page, 0).inputValue(), await field(page, 1).inputValue()], ["第一个标签页写的", "第二个标签页写的"]);
        // What is emptied in one tab does not come back through the other one.
        const stored = () => page.evaluate(() => localStorage.getItem("tweetToaster.translations.v1"));
        await box(page, 1).check();
        await field(page, 1).fill("");
        await page.waitForFunction(() => !localStorage.getItem("tweetToaster.translations.v1").includes("第二个标签页写的"));
        await field(second, 0).fill("第二个标签页改的");
        await page.waitForFunction(() => localStorage.getItem("tweetToaster.translations.v1").includes("第二个标签页改的"));
        assert.doesNotMatch(await stored(), /第二个标签页写的/);

        // The server has forgotten the query; the posts are read again while the user keeps typing.
        let expired = false;
        await page.route("**/api/render", (route) => {
          if (expired) return route.continue();
          expired = true;
          return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: { code: "SNAPSHOT_EXPIRED", message: "x" } }) });
        });
        let release;
        const reading = new Promise((resolve) => { release = resolve; });
        await page.route("**/api/tweet", async (route) => { await reading; await route.continue(); });
        await page.evaluate(() => { window.saveAs = () => {}; });
        await field(page, 0).fill("导出时");
        const shortcut = await page.evaluate(() => /Mac/.test(navigator.platform)) ? "Meta+s" : "Control+s";
        const readingAgain = page.waitForRequest("**/api/tweet");
        await page.keyboard.press(shortcut);
        await readingAgain;
        await page.keyboard.type("还在写");
        release();
        await page.locator("#export-result").waitFor({ state: "visible", timeout: 45000 });
        await page.keyboard.type("，没有断");
        assert.equal(await field(page, 0).inputValue(), "导出时还在写，没有断");
      } finally { await context.close(); }
    });

    await t.test("on a small phone everything fits, in the longer language too, and can be hit with a thumb", async () => {
      const page = await open({ width: 320, height: 568, phone: true });
      try {
        await page.locator("#language-switch [data-language='en']").click();
        await load(page);
        await field(page, 0).fill("Fits");
        const layout = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, bar: document.querySelector("#action-bar").getBoundingClientRect().height }));
        assert.equal(layout.width, 320, "no sideways scrolling");
        assert.ok(layout.bar < 90, `the actions fit in one row, not ${layout.bar}px`);
        await page.locator("#manage-assets").click();
        const star = await page.locator("#builtin-assets-grid .pin-button").first().boundingBox();
        assert.ok(star.width >= 44 && star.height >= 44, JSON.stringify(star));
        await page.locator("#close-library").click();
        await page.locator("#reset-button").click();
        const undo = await page.locator("#status .status-action").boundingBox();
        assert.ok(undo.width >= 44 && undo.height >= 44, JSON.stringify(undo));
        await page.locator("#status .status-action").click();
        assert.equal(await field(page, 0).inputValue(), "Fits");
      } finally { await page.close(); }
    });

    await t.test("nothing in the interface reaches the exported card", async () => {
      // Whatever the page around it does, the card inherits exactly this. The
      // server lays out the same file, so a difference here would mean a
      // preview that lies or pictures that change with a restyling.
      const expected = {
        fontFamily: "Inter, Segoe UI, PingFang SC, Microsoft YaHei, Arial, sans-serif", fontSize: "16px", fontWeight: "400",
        fontStyle: "normal", lineHeight: "normal", letterSpacing: "normal", color: "rgb(23, 32, 42)", width: "640px"
      };
      const inherited = (page) => page.locator("#capture").evaluate((node) => {
        const style = getComputedStyle(node);
        return Object.fromEntries(["fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "letterSpacing", "color", "width"].map((name) => [name, style[name].replace(/["']/g, "")]));
      });
      for (const options of [{ width: 1440 }, { width: 960 }, { width: 390, phone: true }, { width: 720, height: 2000, query: "?render=1" }]) {
        const page = await open(options);
        try { assert.deepEqual(await inherited(page), expected, JSON.stringify(options)); } finally { await page.close(); }
      }
    });

    assert.deepEqual(errors, [], "no uncaught errors in the page");
  } finally {
    holdQuery?.();
    await browser?.close();
    await jobs.close();
    await renderer.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(cacheDir, { recursive: true, force: true });
  }
}
