import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { BotRenderer } from "../src/renderer.mjs";

const chromePath = process.env.CHROMIUM_PATH || (process.platform === "darwin"
  ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  : undefined);
const timeout = { timeout: 60000 };

// A stand-in for the real page: it draws coloured bands at exact offsets, can
// report a failure of its own, and can try to reach another origin.
const fixtureHtml = `<!doctype html><html><body style="margin:0">
<div id="capture" style="position:relative;width:640px;height:120px;background:#fff"></div>
<script>
window.TweetToaster = { async renderForBot(data) {
  if (data.fail) throw Object.assign(new Error(data.fail), { code: data.code });
  const capture = document.getElementById("capture");
  capture.style.height = (data.height || 120) + "px";
  capture.replaceChildren();
  for (const band of data.bands || []) {
    const node = document.createElement("div");
    node.style.cssText = "position:absolute;left:0;width:640px;top:" + band.top + "px;height:" + band.height + "px;background:" + band.color;
    capture.append(node);
  }
  if (data.probe) {
    await fetch(data.probe, { mode: "no-cors" }).catch(() => {});
    await new Promise((resolve) => {
      const image = new Image();
      image.onload = image.onerror = resolve;
      image.src = data.probe + "?image";
    });
  }
  window.__tweetToasterReady = true;
} };
</script></body></html>`;

async function fixture(t, options = {}) {
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "tweet-toaster-render-limits-"));
  const state = { navigations: 0, brokenLoads: 0 };
  const server = http.createServer((request, response) => {
    if (request.url === "/?render=1") {
      state.navigations += 1;
      if (state.brokenLoads > 0) {
        state.brokenLoads -= 1;
        return response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><div id='capture'>not ready</div>");
      }
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(fixtureHtml);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const renderer = new BotRenderer({
    origin: `http://127.0.0.1:${server.address().port}`, cacheDir, executablePath: chromePath, ...options
  });
  t.after(async () => {
    await renderer.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(cacheDir, { recursive: true, force: true });
  });
  return { renderer, cacheDir, state };
}

// Decode with a browser: the project deliberately has no image library.
async function samplePng(t, file, points) {
  const browser = await chromium.launch({ headless: true, executablePath: chromePath });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const base64 = (await readFile(file)).toString("base64");
  return page.evaluate(async ({ base64, points }) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${base64}`)).blob());
    const context = new OffscreenCanvas(1, 1).getContext("2d");
    return {
      width: bitmap.width,
      height: bitmap.height,
      colors: points.map(([x, y]) => {
        context.clearRect(0, 0, 1, 1);
        context.drawImage(bitmap, x, y, 1, 1, 0, 0, 1, 1);
        return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)].join(",");
      })
    };
  }, { base64, points });
}

test("an export taller than a GPU texture is captured whole instead of wrapping around", timeout, async (t) => {
  const { renderer, cacheDir } = await fixture(t);
  // 9000 CSS px is 18000 device px, beyond the 16384px texture limit at which
  // GPU-composited captures silently repeat the top of the image.
  const filename = await renderer.render({
    height: 9000,
    bands: [
      { top: 0, height: 100, color: "rgb(255,0,0)" },
      { top: 8200, height: 100, color: "rgb(0,160,0)" },
      { top: 8900, height: 100, color: "rgb(0,0,255)" }
    ]
  });
  const image = await samplePng(t, path.join(cacheDir, `${filename}.png`), [
    [640, 100], [640, 8000], [640, 16500], [640, 17000], [640, 17900]
  ]);
  assert.equal(image.width, 1280);
  assert.equal(image.height, 18000);
  assert.deepEqual(image.colors, ["255,0,0", "255,255,255", "0,160,0", "255,255,255", "0,0,255"]);
});

test("an image beyond the height limit is refused once, without restarting Chromium", timeout, async (t) => {
  const { renderer, cacheDir, state } = await fixture(t, { maxHeight: 1000 });
  await renderer.start();
  const child = renderer.browserServer.process();
  await assert.rejects(renderer.render({ height: 1001 }), (error) => {
    assert.equal(error.code, "IMAGE_TOO_TALL");
    assert.equal(error.status, 422);
    assert.match(error.message, /2002 像素/);
    return true;
  });
  assert.equal(state.navigations, 1, "a deterministic refusal is not retried");
  assert.equal(renderer.browserServer.process(), child, "and does not cost a browser restart");
  assert.deepEqual(await readdir(cacheDir), []);
  const filename = await renderer.render({ height: 1000 });
  assert.equal((await readFile(path.join(cacheDir, `${filename}.png`))).readUInt32BE(20), 2000);
  assert.throws(() => new BotRenderer({ origin: "http://127.0.0.1", cacheDir, maxHeight: 100 }), TypeError);
});

test("a failure reported by the page is final and keeps its code; a page that failed to load is retried", timeout, async (t) => {
  const { renderer, cacheDir, state } = await fixture(t);
  await renderer.start();
  const child = renderer.browserServer.process();
  await assert.rejects(renderer.render({ fail: "选中的推文已不可用", code: "SELECTION_NOT_FOUND" }), (error) => {
    assert.equal(error.code, "SELECTION_NOT_FOUND");
    assert.equal(error.message, "选中的推文已不可用");
    return true;
  });
  await assert.rejects(renderer.render({ fail: "no code" }), { code: "RENDER_FAILED" });
  assert.equal(state.navigations, 2);
  assert.equal(renderer.browserServer.process(), child);
  assert.deepEqual(await readdir(cacheDir), []);

  state.brokenLoads = 1;
  const filename = await renderer.render({});
  assert.equal(state.navigations, 4, "the broken load was tried again once");
  assert.deepEqual(await readdir(cacheDir), [`${filename}.png`]);
});

test("generated file names cannot be guessed, and stale files of either naming scheme are pruned", timeout, async (t) => {
  const { renderer, cacheDir } = await fixture(t);
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  for (const name of ["1500000000000-abc123.png", "1500000000000-0123456789abcdef.png", "notes.txt", "unrelated.png"]) {
    await writeFile(path.join(cacheDir, name), "x");
    await utimes(path.join(cacheDir, name), old, old);
  }
  await writeFile(path.join(cacheDir, "1700000000000-fresh1.png"), "x");
  const first = await renderer.render({});
  const second = await renderer.render({});
  for (const name of [first, second]) assert.match(name, /^\d{13}-[0-9a-f]{16}$/);
  assert.notEqual(first.split("-")[1], second.split("-")[1]);
  assert.deepEqual((await readdir(cacheDir)).sort(), [
    "1700000000000-fresh1.png", `${first}.png`, `${second}.png`, "notes.txt", "unrelated.png"
  ].sort());
});

test("the render page can reach this server only", timeout, async (t) => {
  let probes = 0;
  const outside = http.createServer((request, response) => {
    probes += 1;
    response.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" }).end();
  });
  await new Promise((resolve) => outside.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { outside.closeAllConnections(); outside.close(resolve); }));
  const { renderer, cacheDir } = await fixture(t);
  const filename = await renderer.render({ probe: `http://127.0.0.1:${outside.address().port}/internal` });
  assert.equal(probes, 0, "neither fetch() nor an <img> may leave the renderer's own origin");
  assert.deepEqual(await readdir(cacheDir), [`${filename}.png`]);
});
