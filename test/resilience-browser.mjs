import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { devices } from "playwright-core";
import { createTweetToasterServer } from "../src/app.mjs";
import { MemoryJobQueue } from "../src/jobs.mjs";
import { BotRenderer } from "../src/renderer.mjs";
import { MemorySnapshotStore } from "../src/snapshots.mjs";
import { normalizedConversation } from "./fixtures.mjs";

const chromePath = process.env.CHROMIUM_PATH || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
const STATUS_URL = "https://x.com/minatoaqua/status/1383771374183878658";

// Everything a person can lose or be confused by when the network, the
// server or the browser misbehaves. Run identically in Chromium and WebKit;
// the server always renders PNGs in Chromium, as in production.
export async function resilienceBrowserSuite(t, browserType) {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), `tweet-toaster-${browserType.name()}-resilience-`));
  const jobs = new MemoryJobQueue();
  let elapsed = 0;
  let current = normalizedConversation();
  let queries = 0;
  const rendered = [];
  let renderer;
  const server = createTweetToasterServer({
    provider: { fetchTweet: async () => { queries += 1; return structuredClone(current); } },
    snapshots: new MemorySnapshotStore({ ttlMs: 1000, now: () => elapsed }),
    jobs,
    renderBot: (payload, options) => { rendered.push(payload); return renderer.render(payload, options); },
    cacheDir
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  renderer = new BotRenderer({ origin, cacheDir, executablePath: chromePath });
  const expire = () => { elapsed += 1000; };
  let browser;
  const errors = [];

  const newPage = async ({ mobile = false, init, target = "/", locale = "zh-CN" } = {}) => {
    const page = await browser.newPage({
      ...(mobile ? devices["iPhone 13"] : { viewport: { width: 1280, height: 800 } }),
      locale, timezoneId: "Asia/Shanghai", acceptDownloads: true
    });
    page.setDefaultTimeout(15000);
    page.on("pageerror", (error) => errors.push(error.message));
    if (init) await page.addInitScript(init);
    await page.goto(`${origin}${target}`, { waitUntil: "networkidle" });
    return page;
  };
  const ready = (page) => page.locator("#logo-select option[value='none']").waitFor({ state: "attached" });
  const fields = (page) => page.locator("#translation-list textarea");
  const query = async (page, input = "minatoaqua") => {
    await page.locator("#tweet-url").fill(input);
    await Promise.all([
      page.waitForResponse((response) => response.url().endsWith("/api/tweet")),
      page.locator("#query-button").click()
    ]);
    await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
  };
  const download = async (page) => {
    const started = page.waitForEvent("download", { timeout: 60000 });
    await page.locator("#download-button").click();
    const file = await readFile(await (await started).path());
    assert.equal(file.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    await page.waitForFunction(() => !document.querySelector("#download-button").disabled);
    return file;
  };
  const failedDownload = async (page) => {
    await page.locator("#download-button").click();
    await page.locator("#export-status.error").waitFor({ state: "visible" });
    await page.waitForFunction(() => !document.querySelector("#download-button").disabled);
    return page.locator("#export-status").innerText();
  };

  try {
    browser = await browserType.launch({ headless: true, ...(browserType.name() === "chromium" ? { executablePath: chromePath } : {}) });

    await t.test("translations and selection survive a reload, and the address names the loaded posts", async () => {
      const page = await newPage({ mobile: true });
      try {
        await ready(page);
        await query(page);
        assert.equal(new URL(page.url()).searchParams.get("tweet"), STATUS_URL);
        await fields(page).nth(0).fill("第一条译文\n第二行");
        await page.locator("#translation-list input[type=checkbox]").nth(1).check();
        // Reload at once: the pending save must be flushed when the page is hidden.
        await fields(page).nth(1).fill("回复译文");
        await page.reload({ waitUntil: "networkidle" });
        await fields(page).nth(1).waitFor();
        assert.equal(await page.locator("#tweet-url").inputValue(), STATUS_URL);
        assert.deepEqual(await fields(page).evaluateAll((nodes) => nodes.map((node) => node.value)), ["第一条译文\n第二行", "回复译文"]);
        assert.deepEqual(await page.locator("#translation-list input[type=checkbox]").evaluateAll((nodes) => nodes.map((node) => node.checked)), [true, true]);
        assert.match(await page.locator("#status").innerText(), /已恢复 2 条/);
        assert.equal(await page.locator("#status").evaluate((node) => node.classList.contains("error")), false);
        await page.locator("#show-preview-button").click();
        assert.match(await page.locator("#capture").innerText(), /第一条译文[\s\S]*回复译文/);
        await page.locator("#show-preview-button").click();

        // Emptying a translation forgets it; the other one stays.
        await fields(page).nth(0).fill("");
        await page.reload({ waitUntil: "networkidle" });
        await fields(page).nth(1).waitFor();
        assert.deepEqual(await fields(page).evaluateAll((nodes) => nodes.map((node) => node.value)), ["", "回复译文"]);
        assert.match(await page.locator("#status").innerText(), /已恢复 1 条/);

        await page.locator("#reset-button").click();
        assert.equal(new URL(page.url()).searchParams.has("tweet"), false);
        await page.reload({ waitUntil: "networkidle" });
        await ready(page);
        assert.equal(await page.locator("#translation-panel").isVisible(), false, "starting over is not undone by a reload");
        // The work itself is kept for the next time these posts are loaded.
        await query(page);
        assert.equal(await fields(page).nth(1).inputValue(), "回复译文");
      } finally { await page.close(); }
    });

    await t.test("an expired query is re-read and exported without losing any work", async () => {
      current = normalizedConversation();
      const page = await newPage({ mobile: true });
      try {
        await ready(page);
        await query(page);
        await page.locator("#logo-select").selectOption("none");
        await fields(page).nth(0).fill("过期后也要保留的译文");
        const before = { queries, renders: rendered.length };
        expire();
        await download(page);
        assert.equal(queries, before.queries + 1, "the posts are read again exactly once");
        assert.equal(rendered.length, before.renders + 1);
        assert.equal(rendered.at(-1).selection[0].translation, "过期后也要保留的译文");
        assert.equal(await fields(page).nth(0).inputValue(), "过期后也要保留的译文");
        assert.equal(await page.locator("#export-status").isVisible(), false);
        assert.equal(await page.locator("#export-result").isVisible(), true);

        // If the post itself changed, the image must not differ silently from
        // the preview the user approved: refresh the preview and ask again.
        current.tweets[0].text = "投稿者が編集した新しい本文";
        expire();
        const changed = await failedDownload(page);
        assert.match(changed, /变化[\s\S]*译文已保留/);
        assert.equal(rendered.length, before.renders + 1, "nothing was rendered from unconfirmed content");
        assert.equal(await fields(page).nth(0).inputValue(), "过期后也要保留的译文");
        assert.match(await page.locator("#translation-list .original").first().innerText(), /編集した新しい本文/);
        await download(page);
        assert.match(rendered.at(-1).data.tweets[0].text, /編集した新しい本文/);
        assert.equal(rendered.at(-1).selection[0].translation, "过期后也要保留的译文");

        // A selected post that has disappeared is reported, never dropped quietly.
        await page.locator("#translation-list input[type=checkbox]").nth(1).check();
        await fields(page).nth(1).fill("这条回复稍后被删除");
        const renders = rendered.length;
        const reply = current.tweets.pop();
        expire();
        const missing = await failedDownload(page);
        assert.match(missing, /1 条选中的推文已不在结果中/);
        assert.equal(rendered.length, renders);
        assert.equal(await fields(page).count(), 1);
        assert.equal(await fields(page).nth(0).inputValue(), "过期后也要保留的译文");
        await download(page);
        assert.equal(rendered.at(-1).selection.length, 1);
        // When the post is available again, so is the translation written for it.
        current.tweets.push(reply);
        await query(page);
        assert.equal(await fields(page).nth(1).inputValue(), "这条回复稍后被删除");
        assert.equal(await page.locator("#translation-list input[type=checkbox]").nth(1).isChecked(), true);
      } finally { await page.close(); }
    });

    await t.test("network and proxy failures are explained in the interface language, and polling tolerates a dropped connection", async () => {
      current = normalizedConversation();
      const page = await newPage();
      try {
        await ready(page);
        const failQuery = async (handler) => {
          await page.route("**/api/tweet", handler);
          await page.locator("#tweet-url").fill("minatoaqua");
          await page.locator("#query-button").click();
          await page.locator("#status.error").waitFor({ state: "visible" });
          await page.waitForFunction(() => !document.querySelector("#tweet-form").hasAttribute("aria-busy"));
          await page.unroute("**/api/tweet");
          return page.locator("#status").innerText();
        };
        const offline = await failQuery((route) => route.abort("connectionfailed"));
        assert.match(offline, /网络连接失败/);
        assert.doesNotMatch(offline, /fetch|Load failed|NetworkError/i);
        await page.locator("#language-switch button[data-language='en']").click();
        assert.match(await page.locator("#status").innerText(), /Network error/);
        await page.locator("#language-switch button[data-language='zh']").click();

        const gateway = await failQuery((route) => route.fulfill({ status: 502, contentType: "text/html", body: "<!DOCTYPE html><h1>Bad gateway</h1>" }));
        assert.match(gateway, /服务暂时不可用（502）/);
        assert.doesNotMatch(gateway, /Unexpected|token|JSON|DOCTYPE/i);
        const html = await failQuery((route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html>captive portal</html>" }));
        assert.match(html, /服务暂时不可用/);
        const limited = await failQuery((route) => route.fulfill({
          status: 429, contentType: "application/json", headers: { "retry-after": "20" },
          body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "请求过于频繁，请稍后再试" } })
        }));
        assert.match(limited, /过于频繁/);
        assert.match(await failQuery((route) => route.fulfill({ status: 429, contentType: "text/plain", body: "error code: 1015" })), /过于频繁/);
        // A reverse proxy refusing a large logo answers with its own HTML page.
        assert.match(await failQuery((route) => route.fulfill({
          status: 413, contentType: "text/html", body: "<html><h1>413 Request Entity Too Large</h1></html>"
        })), /内容过大.*更小的 Logo/);
        assert.equal(await page.locator("#query-button").isEnabled(), true);

        await query(page);
        assert.equal(await page.locator("#status").isVisible(), false);
        await page.locator("#logo-select").selectOption("none");
        await fields(page).nth(0).fill("轮询中断也能完成");
        let dropped = 0;
        await page.route("**/api/get_task=*", (route) => (dropped++ < 2 ? route.abort("connectionreset") : route.continue()));
        await download(page);
        assert.equal(dropped > 2, true, "the export continued after two failed status requests");
        await page.unroute("**/api/get_task=*");

        await page.route("**/cache/*.png", (route) => route.abort("connectionfailed"));
        assert.match(await failedDownload(page), /图片生成失败：网络连接失败/);
        await page.unroute("**/cache/*.png");
      } finally { await page.close(); }
    });

    await t.test("after an export the image can be opened or shared when the browser will not download it", async () => {
      current = normalizedConversation();
      const page = await newPage({ mobile: true, init: () => {
        window.__shared = [];
        Object.defineProperty(navigator, "canShare", { configurable: true, value: (data) => Boolean(data?.files?.length) });
        Object.defineProperty(navigator, "share", { configurable: true, value: async (data) => {
          if (window.__shareFailure) throw new DOMException("share", window.__shareFailure);
          window.__shared.push({ files: data.files.length, name: data.files[0].name, type: data.files[0].type, size: data.files[0].size });
        } });
      } });
      try {
        await ready(page);
        await query(page);
        await page.locator("#logo-select").selectOption("none");
        assert.equal(await page.locator("#export-result").isVisible(), false);
        await fields(page).nth(0).fill("分享这张图");
        const png = await download(page);
        await page.locator("#export-result").waitFor({ state: "visible" });
        const href = await page.locator("#open-image").getAttribute("href");
        assert.match(href, /^\/cache\/\d{13}-[0-9a-f]{16}\.png$/);
        assert.equal(await page.locator("#open-image").getAttribute("target"), "_blank");
        const opened = await page.evaluate(async (url) => {
          const response = await fetch(url);
          return { status: response.status, type: response.headers.get("content-type"), cache: response.headers.get("cache-control"), size: (await response.arrayBuffer()).byteLength };
        }, href);
        assert.deepEqual(opened, { status: 200, type: "image/png", cache: "private, no-store", size: png.length });

        assert.equal(await page.locator("#share-image").isVisible(), true);
        assert.match(await page.locator("#share-image").innerText(), /^分享/);
        await page.locator("#share-image").click();
        await page.waitForFunction(() => window.__shared.length === 1);
        assert.deepEqual(await page.evaluate(() => window.__shared[0]), {
          files: 1, name: "TweetToaster-minatoaqua-1383771374183878658.png", type: "image/png", size: png.length
        });
        // Dismissing the share sheet is not an error; a refusal is explained.
        await page.evaluate(() => { window.__shareFailure = "AbortError"; });
        await page.locator("#share-image").click();
        assert.equal(await page.locator("#export-status").isVisible(), false);
        await page.evaluate(() => { window.__shareFailure = "NotAllowedError"; });
        await page.locator("#share-image").click();
        await page.locator("#export-status.error").waitFor({ state: "visible" });
        assert.match(await page.locator("#export-status").innerText(), /打开图片/);
        const bar = await page.locator("#action-bar").boundingBox();
        assert.ok(bar.x >= 0 && bar.x + bar.width <= 391 && bar.y >= 0, JSON.stringify(bar));

        // The row describes the last export only: any edit retires it.
        await page.locator("#edit-view-button").click();
        await fields(page).nth(0).fill("改了一个字");
        assert.equal(await page.locator("#export-result").isVisible(), false);
      } finally { await page.close(); }

      const plain = await newPage({ init: () => {
        for (const name of ["canShare", "share"]) Object.defineProperty(navigator, name, { configurable: true, value: undefined });
      } });
      try {
        await ready(plain);
        await query(plain);
        await download(plain);
        await plain.locator("#export-result").waitFor({ state: "visible" });
        assert.equal(await plain.locator("#share-image").isVisible(), false, "no share button without the Web Share API");
        assert.equal(await plain.locator("#open-image").isVisible(), true);
      } finally { await plain.close(); }
    });

    await t.test("legacy Bot threads show every translation in full, and a template cannot paint over a post", async () => {
      const page = await newPage({ target: "/?render=1" });
      try {
        const data = normalizedConversation();
        data.tweets[0].focal = false;
        data.tweets[0].relation = "context";
        data.tweets[1].focal = true;
        data.tweets[1].relation = "target";
        data.focalIndex = 1;
        const matsuri = await readFile(path.resolve("Matsuri_translation/frontend/templates/matsuri.txt"), "utf8");
        const visibleText = () => page.locator("#capture .translation-block").evaluateAll((blocks) => blocks.map((block) => {
          const text = block.querySelector(".template-translation-text");
          const inner = text.getBoundingClientRect();
          const outer = block.getBoundingClientRect();
          return { text: text.textContent, inside: inner.height > 0 && inner.top >= outer.top && inner.bottom <= outer.bottom };
        }));
        await page.evaluate((payload) => window.TweetToaster.renderForBot(payload), {
          data, translate: "##1\n上下文推文的译文\n##2\n目标推文的译文", template: matsuri, logo: "none", noLikes: true
        });
        assert.deepEqual(await visibleText(), [
          { text: "上下文推文的译文", inside: true }, { text: "目标推文的译文", inside: true }
        ], "the stock overlay style for replies would be clipped to a sliver on this card");
        // A second style that flows normally is still honoured for non-target posts.
        await page.evaluate((payload) => window.TweetToaster.renderForBot(payload), {
          data, translate: "##1\n上文\n##2\n正文", logo: "none", noLikes: true,
          template: "<!--主--><div>MAIN {T}</div><!--主--><!--回复--><div>REPLY {T}</div><!--回复-->"
        });
        assert.deepEqual(await page.locator("#capture .translation-block").allInnerTexts(), ["REPLY 上文", "MAIN 正文"]);

        for (const position of ["fixed", "absolute"]) {
          await page.evaluate((payload) => window.TweetToaster.renderForBot(payload), {
            data, selection: [{ id: data.tweets[0].id, translation: "覆盖" }], logo: "none", noLikes: true,
            template: `<div style="position:${position};top:0;left:0;width:640px;height:400px;background:#000;z-index:99999">FORGED {T}</div>`
          });
          const hit = await page.locator("#capture .tweet-text").first().evaluate((node) => {
            const box = node.getBoundingClientRect();
            const top = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
            return { inPost: Boolean(top?.closest(".tweet-card")), inTemplate: Boolean(top?.closest(".translation-block")) };
          });
          assert.deepEqual(hit, { inPost: true, inTemplate: false }, `position:${position} must stay inside the template's own block`);
        }
        assert.equal(await page.locator("#capture .tweet-text").first().getAttribute("lang"), "ja",
          "a post keeps its own language, so Japanese is not drawn with Chinese glyph forms");
      } finally { await page.close(); }
    });

    await t.test("template links select bundled templates without touching the user's draft, and never load other sites", async () => {
      const page = await newPage();
      try {
        await ready(page);
        await page.locator(".template-details summary").click();
        await page.locator("#template-input").fill("<div>MY DRAFT {T}</div>");
        await page.waitForFunction(() => document.querySelector("#logo-select").value === "draft");
        // The draft is written to IndexedDB a quarter second after typing
        // stops. Wait for that commit itself rather than for a fixed time.
        const draftSaved = () => page.evaluate(() => new Promise((resolve) => {
          const opening = indexedDB.open("tweetToasterAssets", 1);
          opening.onerror = () => resolve(false);
          opening.onsuccess = () => {
            const reading = opening.result.transaction("assets", "readonly").objectStore("assets").get("advanced-template-draft");
            reading.onerror = () => { opening.result.close(); resolve(false); };
            reading.onsuccess = () => { opening.result.close(); resolve(reading.result?.html === "<div>MY DRAFT {T}</div>"); };
          };
        }));
        for (let attempt = 0; !(await draftSaved()); attempt += 1) {
          assert.ok(attempt < 100, "the template draft was never saved");
          await page.waitForTimeout(50);
        }
        await page.goto(`${origin}/?template=/template/suisei.txt`, { waitUntil: "networkidle" });
        await ready(page);
        assert.equal(await page.locator("#logo-select").inputValue(), "builtin:suisei");
        assert.equal(await page.locator("#template-input").inputValue(), "<div>MY DRAFT {T}</div>");
        assert.equal(await page.locator("#status.error").count(), 0);
        await page.goto(origin, { waitUntil: "networkidle" });
        await ready(page);
        assert.equal(await page.locator("#logo-select").inputValue(), "draft", "a link changes this visit only, not the saved choice");
        assert.equal(await page.locator("#template-input").inputValue(), "<div>MY DRAFT {T}</div>");

        const outside = [];
        page.on("request", (request) => { if (!request.url().startsWith(origin)) outside.push(request.url()); });
        for (const link of ["https://attacker.example/t.txt", "//attacker.example/t.txt", "/api/health", "/template/absent.txt"]) {
          await page.goto(`${origin}/?template=${encodeURIComponent(link)}`, { waitUntil: "networkidle" });
          await page.locator("#status.error").waitFor({ state: "visible" });
          assert.equal(await page.locator("#template-input").inputValue(), "<div>MY DRAFT {T}</div>", link);
        }
        assert.deepEqual(outside, []);

        // Picking two assets in quick succession: the slower, earlier one must not win.
        await page.goto(origin, { waitUntil: "networkidle" });
        await ready(page);
        await page.route("**/templates/suisei.txt", async (route) => {
          await new Promise((resolve) => setTimeout(resolve, 400));
          await route.continue();
        });
        const slowerEarlierChoice = page.waitForResponse((response) => response.url().endsWith("/templates/suisei.txt"));
        await page.evaluate(() => {
          const select = document.querySelector("#logo-select");
          for (const value of ["builtin:suisei", "builtin:fubuki"]) {
            select.value = value;
            select.dispatchEvent(new Event("change", { bubbles: true }));
          }
        });
        await (await slowerEarlierChoice).finished();
        await page.waitForTimeout(150); // Let the page act on the late response, if it is going to.
        assert.equal(await page.locator("#logo-select").inputValue(), "builtin:fubuki");
        await query(page);
        await fields(page).nth(0).fill("茶铺");
        assert.match(await page.locator("#capture .translation-block img").first().getAttribute("src"), /fbk_small/);
      } finally { await page.close(); }
    });

    assert.deepEqual(errors, [], "no uncaught errors in the page");
  } finally {
    await browser?.close();
    await jobs.close();
    await renderer.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(cacheDir, { recursive: true, force: true });
  }
}
