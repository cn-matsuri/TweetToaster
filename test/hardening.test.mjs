import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { readdirSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import test from "node:test";
import { createTweetToasterServer } from "../src/app.mjs";
import { MemoryJobQueue } from "../src/jobs.mjs";
import { ByteBudget, ClientLimits } from "../src/limits.mjs";
import { MediaProxy } from "../src/remote.mjs";
import { MemorySnapshotStore } from "../src/snapshots.mjs";
import { normalizedTweet } from "./fixtures.mjs";

const STATUS_URL = "https://x.com/minatoaqua/status/1383771374183878658";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

async function start(t, options = {}) {
  const calls = { provider: [], render: [] };
  const jobs = options.jobs || new MemoryJobQueue();
  const server = createTweetToasterServer({
    provider: { fetchTweet: async (input) => { calls.provider.push(input); return normalizedTweet(); } },
    renderBot: async (payload) => { calls.render.push(payload); return "rendered"; },
    ...options,
    jobs
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await jobs.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  // node:http rather than fetch(): tests need Sec-Fetch-* and exact headers.
  const call = (target, { method = "GET", headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined || typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    const request = http.request(`${origin}${target}`, {
      method,
      headers: payload === undefined ? headers : { "content-type": "application/json", ...headers }
    }, (response) => {
      const chunks = [];
      response.on("data", (chunk) => chunks.push(chunk));
      response.on("end", () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString("utf8")); } catch { /* Not JSON. */ }
        resolve({ status: response.statusCode, headers: response.headers, raw, json });
      });
    });
    request.on("error", reject);
    request.end(payload);
  });

  // A raw socket can send request targets no HTTP client library would build.
  const raw = (target, extraHeaders = "") => new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\n${extraHeaders}Connection: close\r\n\r\n`);
    });
    let data = "";
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("close", () => resolve(data.split("\r\n")[0] || "(no response)"));
    socket.on("error", () => resolve("(socket error)"));
    socket.setTimeout(3000, () => { socket.destroy(); resolve("(no response)"); });
  });

  const poll = async (taskId) => {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const task = (await call(`/api/get_task=${taskId}`)).json;
      if (task.state === "SUCCESS" || task.state === "FAILURE") return task;
      await sleep(5);
    }
    assert.fail("task did not reach a terminal state");
  };
  return { origin, port, calls, jobs, call, raw, poll, server };
}

const visitor = (address) => ({ "cf-connecting-ip": address });

test("hostile request targets get a 4xx answer and can never take the process down", async (t) => {
  const rejections = [];
  const onRejection = (reason) => rejections.push(reason);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  const logged = t.mock.method(console, "error", () => {});
  const { raw, call } = await start(t);
  for (const [target, expected] of [
    ["//[/", /^HTTP\/1\.1 404/],
    ["//[::1", /^HTTP\/1\.1 404/],
    ["http://[/", /^HTTP\/1\.1 400/],
    ["/%zz", /^HTTP\/1\.1 400/],
    ["/%E0%A4%A", /^HTTP\/1\.1 400/],
    ["/cache/%00.png", /^HTTP\/1\.1 400/],
    ["/..%2f..%2fpackage.json", /^HTTP\/1\.1 404/],
    ["/templates/../../../package.json", /^HTTP\/1\.1 404/],
    ["/api/get_task=%zz", /^HTTP\/1\.1 200/],
    ["/api/media?url=%", /^HTTP\/1\.1 400/]
  ]) {
    assert.match(await raw(target), expected, target);
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(rejections, []);
  assert.equal(logged.mock.callCount(), 0, "client mistakes are not server errors and must not flood the log");
  assert.equal((await call("/api/health")).json.status, "ok");
  // A doubled slash from a sloppy base URL still reaches the API.
  assert.equal((await call("//api/health")).json.status, "ok");
});

test("only GET, HEAD and POST are served, and health reports the packaged version", async (t) => {
  const { call } = await start(t);
  for (const method of ["DELETE", "PUT", "PATCH", "OPTIONS"]) {
    const response = await call("/api/health", { method });
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.allow, "GET, HEAD, POST");
    assert.equal(response.json.error.code, "METHOD_NOT_ALLOWED");
  }
  const head = await call("/api/health", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.raw.length, 0);
  const { default: manifest } = await import("../package.json", { with: { type: "json" } });
  assert.equal((await call("/api/health")).json.version, manifest.version);
  assert.equal((await call("/api/nothing-here")).json.error.code, "NOT_FOUND");
  assert.equal((await call("/api/health", { method: "POST", body: {} })).status, 404);
});

test("another website cannot spend a visitor's quota or hot-link the image proxy", async (t) => {
  let upstream = 0;
  const media = new MediaProxy({ fetchImpl: async () => { upstream += 1; return new Response(PNG, { headers: { "content-type": "image/png" } }); } });
  const { call, calls } = await start(t, { media });
  const picture = `/api/media?url=${encodeURIComponent("https://pbs.twimg.com/media/a.png")}`;
  for (const site of ["cross-site", "same-site"]) {
    for (const [target, options] of [
      ["/api/tweet", { method: "POST", body: { url: "minatoaqua" } }],
      ["/api/render", { method: "POST", body: { tweet: STATUS_URL, selection: [{ id: "1383771374183878658", translation: "" }] } }],
      ["/api/auto", { method: "POST", body: { tweet: STATUS_URL } }],
      ["/api/tasks", { method: "POST", body: { url: "minatoaqua" } }],
      [picture, {}]
    ]) {
      const response = await call(target, { ...options, headers: { "sec-fetch-site": site } });
      assert.equal(response.status, 403, `${site} ${target}`);
      assert.equal(response.json.error.code, "CROSS_SITE_REQUEST");
    }
  }
  assert.deepEqual(calls.provider, []);
  assert.equal(upstream, 0);
  // The page itself, an address typed by hand, and Bots without Fetch Metadata all work.
  for (const headers of [{ "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}]) {
    assert.equal((await call("/api/tweet", { method: "POST", body: { url: "minatoaqua" }, headers })).status, 200);
    const image = await call(picture, { headers });
    assert.equal(image.status, 200);
    assert.equal(image.headers["cross-origin-resource-policy"], "same-origin");
  }
});

test("per-client rate limits answer 429 with Retry-After and leave other clients alone", async (t) => {
  const limits = new ClientLimits({ limits: { query: 2, render: 1, media: 1 }, log: () => {} });
  t.after(() => limits.close());
  const media = new MediaProxy({ fetchImpl: async () => new Response(PNG, { headers: { "content-type": "image/png" } }) });
  const { call, calls } = await start(t, { limits, media });
  const query = (address) => call("/api/tweet", { method: "POST", body: { url: "minatoaqua" }, headers: address ? visitor(address) : {} });
  assert.equal((await query("203.0.113.7")).status, 200);
  assert.equal((await query("203.0.113.7")).status, 200);
  const limited = await query("203.0.113.7");
  assert.equal(limited.status, 429);
  assert.equal(limited.json.error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal((await call("/api/tasks", { method: "POST", body: { url: "minatoaqua" }, headers: visitor("203.0.113.7") })).status, 429,
    "the legacy query endpoint shares the query budget");
  assert.equal(calls.provider.length, 2, "a limited request never reaches the upstream");
  assert.equal((await query("203.0.113.8")).status, 200);
  assert.equal((await query("2001:db8:1:2::1")).status, 200);
  assert.equal((await query("2001:db8:1:2::2")).status, 200);
  assert.equal((await query("2001:db8:1:2:ffff::3")).status, 429, "one IPv6 /64 is one client");
  for (let index = 0; index < 5; index += 1) assert.equal((await query(null)).status, 200, "local callers are not throttled");

  const render = (address) => call("/api/auto", { method: "POST", body: { tweet: STATUS_URL }, headers: visitor(address) });
  assert.equal((await render("203.0.113.9")).status, 200);
  assert.equal((await render("203.0.113.9")).status, 429);
  const picture = `/api/media?url=${encodeURIComponent("https://pbs.twimg.com/media/a.png")}`;
  assert.equal((await call(picture, { headers: visitor("203.0.113.9") })).status, 200);
  assert.equal((await call(picture, { headers: visitor("203.0.113.9") })).status, 429);
  // Polling and static files are cheap and never counted.
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await call("/api/get_task=unknown", { headers: visitor("203.0.113.9") })).status, 200);
  }
});

test("oversized uploads are refused early and large bodies share a bounded memory budget", async (t) => {
  const logged = t.mock.method(console, "error", () => {});
  let finishRender;
  const bodyBudget = new ByteBudget(2000);
  const { call, port, poll } = await start(t, {
    bodyBudget,
    renderBot: () => new Promise((resolve) => { finishRender = resolve; })
  });
  const big = await call("/api/tweet", { method: "POST", body: { url: "x".repeat(70 * 1024) } });
  assert.equal(big.status, 413);
  assert.equal(big.json.error.code, "PAYLOAD_TOO_LARGE");
  assert.equal(big.headers.connection, "close");

  // A declared oversize is answered before a single body byte is sent.
  const declared = await new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write("POST /api/render HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 99999999\r\n\r\n");
    });
    let data = "";
    socket.on("data", (chunk) => { data += chunk; });
    socket.on("close", () => resolve(data));
    socket.setTimeout(3000, () => { socket.destroy(); resolve(data || "(no response)"); });
  });
  assert.match(declared, /^HTTP\/1\.1 413/);

  const request = (padding) => ({ tweet: STATUS_URL, selection: [{ id: "1383771374183878658", translation: "译".repeat(padding) }], logo: "none" });
  const first = await call("/api/render", { method: "POST", body: request(300) });
  assert.equal(first.status, 200);
  assert.ok(bodyBudget.used > 900, "an admitted job keeps its body reserved while it waits and renders");
  const refused = await call("/api/render", { method: "POST", body: request(400) });
  assert.equal(refused.status, 503);
  assert.equal(refused.json.error.code, "SERVER_BUSY");
  assert.equal(refused.headers["retry-after"], "5");
  assert.equal(logged.mock.callCount(), 1, "shedding load is worth one log line, not a stack trace");
  assert.match(String(logged.mock.calls[0].arguments[0]), /^POST \/api\/render: SERVER_BUSY/);
  const invalid = await call("/api/render", { method: "POST", body: { tweet: STATUS_URL, selection: [] } });
  assert.equal(invalid.status, 400);
  const held = bodyBudget.used;
  finishRender("done");
  assert.equal((await poll(first.json.task_id)).state, "SUCCESS");
  assert.equal(bodyBudget.used, 0, `rejected requests release at once (${held} was the running job) and finished jobs release theirs`);
});

test("one client cannot occupy the whole render queue", async (t) => {
  const limits = new ClientLimits({ limits: {}, log: () => {} });
  t.after(() => limits.close());
  const waiting = [];
  const { call, poll } = await start(t, {
    limits,
    jobs: new MemoryJobQueue({ maxPerOwner: 2 }),
    renderBot: () => new Promise((resolve) => { waiting.push(resolve); })
  });
  const submit = (address) => call("/api/auto", { method: "POST", body: { tweet: STATUS_URL }, headers: address ? visitor(address) : {} });
  const first = await submit("203.0.113.7");
  assert.equal((await submit("203.0.113.7")).status, 200);
  const third = await submit("203.0.113.7");
  assert.equal(third.status, 429);
  assert.equal(third.json.error.code, "TOO_MANY_JOBS");
  assert.equal((await submit("203.0.113.8")).status, 200, "another client is unaffected");
  for (let index = 0; index < 4; index += 1) assert.equal((await submit(null)).status, 200, "a local Bot is not capped");
  while (waiting.length < 7) await sleep(5);
  waiting.shift()("done");
  assert.equal((await poll(first.json.task_id)).state, "SUCCESS");
  assert.equal((await submit("203.0.113.7")).status, 200, "a finished job frees the client's slot");
  for (const resolve of waiting) resolve("done");
});

test("a long poll answers when the job ends, and never hangs on unknown or slow jobs", async (t) => {
  let finishRender;
  const { call } = await start(t, { renderBot: () => new Promise((resolve) => { finishRender = resolve; }) });
  const { json: created } = await call("/api/auto", { method: "POST", body: { tweet: STATUS_URL } });
  const startedAt = performance.now();
  setTimeout(() => finishRender("long-poll-result"), 150);
  const finished = (await call(`/api/get_task=${created.task_id}?wait=20`)).json;
  const elapsed = performance.now() - startedAt;
  assert.equal(finished.state, "SUCCESS");
  assert.equal(finished.result, "long-poll-result");
  assert.ok(elapsed >= 100 && elapsed < 5000, `answered after ${Math.round(elapsed)}ms`);
  assert.equal((await call(`/api/get_task=${created.task_id}?wait=20`)).json.state, "SUCCESS", "a finished job answers at once");

  const unknownAt = performance.now();
  assert.equal((await call("/api/get_task=unknown?wait=20")).json.code, "JOB_NOT_FOUND");
  assert.ok(performance.now() - unknownAt < 1000);

  const { json: slow } = await call("/api/auto", { method: "POST", body: { tweet: STATUS_URL } });
  const slowAt = performance.now();
  const pending = (await call(`/api/get_task=${slow.task_id}?wait=1`)).json;
  assert.equal(pending.state, "STARTED", "a wait that runs out reports the job as still running");
  assert.ok(performance.now() - slowAt >= 900);
  assert.notEqual((await call(`/api/get_task=${slow.task_id}?wait=garbage`)).json.state, undefined);
  finishRender("done");
});

test("static files revalidate with 304, cache artwork, and keep generated PNGs out of shared caches", async (t) => {
  const publicDir = await mkdtemp(path.join(os.tmpdir(), "tweet-toaster-static-"));
  const cacheDir = await mkdtemp(path.join(os.tmpdir(), "tweet-toaster-static-cache-"));
  t.after(() => Promise.all([rm(publicDir, { recursive: true, force: true }), rm(cacheDir, { recursive: true, force: true })]));
  await mkdir(path.join(publicDir, "img"));
  await mkdir(path.join(publicDir, "templates"));
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>home</title>");
  await writeFile(path.join(publicDir, "app.js"), "console.log(1);");
  await writeFile(path.join(publicDir, "img", "logo.png"), PNG);
  await writeFile(path.join(publicDir, "templates", "plain.txt"), "<div>{T}</div>");
  await writeFile(path.join(cacheDir, "1796057604232-0123456789abcdef.png"), PNG);
  const { call } = await start(t, { publicDir, cacheDir });

  const home = await call("/");
  assert.equal(home.status, 200);
  assert.match(home.headers["content-type"], /text\/html/);
  assert.equal(home.headers["cache-control"], "no-cache");
  assert.match(home.headers.etag, /^W\/"/);
  assert.match(home.headers["content-security-policy"], /default-src 'self'.*form-action 'self'.*frame-ancestors 'self'/);
  assert.equal(home.headers["x-content-type-options"], "nosniff");
  const unchanged = await call("/", { headers: { "if-none-match": home.headers.etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.raw.length, 0);
  assert.equal((await call("/", { headers: { "if-none-match": `"other", ${home.headers.etag}` } })).status, 304);
  assert.equal((await call("/", { headers: { "if-none-match": '"stale"' } })).status, 200);
  assert.equal((await call("/", { headers: { "if-modified-since": home.headers["last-modified"] } })).status, 304);
  assert.equal((await call("/", { headers: { "if-modified-since": "Mon, 01 Jan 2001 00:00:00 GMT" } })).status, 200);

  assert.equal((await call("/app.js")).headers["cache-control"], "no-cache");
  const logo = await call("/img/logo.png");
  assert.equal(logo.headers["cache-control"], "public, max-age=86400");
  assert.deepEqual(logo.raw, PNG);
  const head = await call("/img/logo.png", { method: "HEAD" });
  assert.equal(head.headers["content-length"], String(PNG.length));
  assert.equal(head.raw.length, 0);
  assert.equal((await call("/template/plain.txt")).raw.toString(), "<div>{T}</div>");
  assert.equal((await call("/templates/plain.txt")).status, 200);

  const generated = await call("/cache/1796057604232-0123456789abcdef.png");
  assert.equal(generated.status, 200);
  assert.equal(generated.headers["cache-control"], "private, no-store");
  assert.deepEqual(generated.raw, PNG);
  for (const missing of ["/img", "/img/", "/templates", "/cache/none.png", "/app.js/extra"]) {
    assert.equal((await call(missing)).status, 404, missing);
  }
});

test("clients that disconnect while a file is being served never leak file descriptors", async (t) => {
  const publicDir = await mkdtemp(path.join(os.tmpdir(), "tweet-toaster-static-leak-"));
  t.after(() => rm(publicDir, { recursive: true, force: true }));
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html>");
  await writeFile(path.join(publicDir, "large.js"), "x".repeat(512 * 1024));
  const { port, call } = await start(t, { publicDir });
  const openDescriptors = () => readdirSync("/dev/fd").length;
  const request = (target, leaveAfter, extra = "") => new Promise((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\n${extra}\r\n`);
      if (leaveAfter === "request") socket.destroy();
      else if (leaveAfter === "moment") setTimeout(() => socket.destroy(), Math.random() * 3);
    });
    socket.on("data", () => { if (leaveAfter === "first-byte") socket.destroy(); });
    socket.on("close", resolve);
    socket.on("error", resolve);
  });
  assert.equal((await call("/large.js")).raw.length, 512 * 1024);
  const before = openDescriptors();
  for (let round = 0; round < 15; round += 1) {
    await Promise.all(["/large.js", "/", "/missing.js"].flatMap((target) => [
      request(target, "request"), request(target, "moment"), request(target, "first-byte"),
      request(target, "moment", "If-None-Match: *\r\n")
    ]));
  }
  await sleep(200);
  // Every abandoned transfer has closed its file; without that, each one
  // would hold a descriptor until the garbage collector happened to run.
  assert.ok(openDescriptors() <= before + 3, `open descriptors grew from ${before} to ${openDescriptors()}`);
  assert.equal((await call("/large.js")).raw.length, 512 * 1024, "and the server still serves the file");
});

test("the image proxy reports client and upstream failures precisely, caches, and shares downloads", async (t) => {
  t.mock.method(console, "error", () => {});
  const requests = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const media = new MediaProxy({ fetchImpl: async (url) => {
    const target = String(url);
    requests.push(target);
    if (target.includes("missing")) return new Response("gone", { status: 404 });
    if (target.includes("broken")) return new Response("oops", { status: 500 });
    if (target.includes("page")) return new Response("<html>", { headers: { "content-type": "text/html" } });
    if (target.includes("vector")) return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
    if (target.includes("leaves")) return new Response(null, { status: 302, headers: { location: "https://example.com/elsewhere.png" } });
    if (target.includes("moves")) return new Response(null, { status: 301, headers: { location: "https://abs.twimg.com/moved.png" } });
    if (target.includes("slow")) await gate;
    return new Response(PNG, { headers: { "content-type": "image/png; charset=binary" } });
  } });
  const { call } = await start(t, { media });
  const picture = (remote) => call(`/api/media?url=${encodeURIComponent(remote)}`);
  for (const [remote, status, code] of [
    ["", 400, "INVALID_REMOTE_URL"],
    ["not a url", 400, "INVALID_REMOTE_URL"],
    ["http://pbs.twimg.com/a.png", 400, "INVALID_REMOTE_URL"],
    ["https://user:secret@pbs.twimg.com/a.png", 400, "INVALID_REMOTE_URL"],
    ["https://pbs.twimg.com:8443/a.png", 400, "INVALID_REMOTE_URL"],
    ["https://example.com/a.png", 400, "UNSUPPORTED_REMOTE_HOST"],
    ["https://pbs.twimg.com.example.com/a.png", 400, "UNSUPPORTED_REMOTE_HOST"],
    ["https://127.0.0.1/a.png", 400, "UNSUPPORTED_REMOTE_HOST"],
    ["https://pbs.twimg.com/missing.png", 404, "REMOTE_FETCH_FAILED"],
    ["https://pbs.twimg.com/broken.png", 502, "REMOTE_FETCH_FAILED"],
    ["https://pbs.twimg.com/page.png", 502, "REMOTE_NOT_IMAGE"],
    ["https://pbs.twimg.com/vector.svg", 502, "REMOTE_NOT_IMAGE"],
    ["https://pbs.twimg.com/leaves.png", 400, "UNSUPPORTED_REMOTE_HOST"]
  ]) {
    const response = await picture(remote);
    assert.equal(response.status, status, remote);
    assert.equal(response.json.error.code, code, remote);
  }
  const moved = await picture("https://pbs.twimg.com/moves.png");
  assert.equal(moved.status, 200);
  assert.deepEqual(requests.slice(-2), ["https://pbs.twimg.com/moves.png", "https://abs.twimg.com/moved.png"]);

  requests.length = 0;
  const first = await picture("https://pbs.twimg.com/media/photo.png");
  assert.equal(first.status, 200);
  assert.equal(first.headers["content-type"], "image/png");
  assert.equal(first.headers["cache-control"], "public, max-age=86400");
  assert.deepEqual(first.raw, PNG);
  assert.equal((await picture("https://pbs.twimg.com/media/photo.png")).status, 200);
  assert.equal(requests.length, 1, "a repeat (the export after the preview) is answered from memory");

  const together = Promise.all([1, 2, 3].map(() => picture("https://pbs.twimg.com/media/slow.png")));
  while (!requests.some((url) => url.includes("slow"))) await sleep(5);
  await sleep(30);
  release();
  assert.deepEqual((await together).map((response) => response.status), [200, 200, 200]);
  assert.equal(requests.filter((url) => url.includes("slow")).length, 1, "identical concurrent requests share one download");
});

test("the image cache is bounded by bytes and evicts the least recently used picture", async () => {
  let now = 0;
  let downloads = 0;
  const proxy = new MediaProxy({
    maxBytes: 40, maxEntryBytes: 30, ttlMs: 1000, now: () => now,
    fetchImpl: async (url) => {
      downloads += 1;
      const size = String(url).includes("huge") ? 31 : 16;
      return new Response(Buffer.alloc(size, 1), { headers: { "content-type": "image/png" } });
    }
  });
  const get = (name) => proxy.get(`https://pbs.twimg.com/${name}.png`);
  await get("a");
  await get("b");
  assert.equal(proxy.byteLength, 32);
  await get("a");
  assert.equal(downloads, 2);
  await get("c");
  assert.equal(proxy.size, 2);
  assert.equal(proxy.byteLength, 32);
  await get("a");
  assert.equal(downloads, 3, "the picture used most recently survives");
  await get("b");
  assert.equal(downloads, 4, "the least recently used one was evicted");
  await get("huge");
  await get("huge");
  assert.equal(downloads, 6, "a picture larger than the per-entry limit is served but never cached");
  now = 1000;
  await get("b");
  assert.equal(downloads, 7, "entries expire");
  proxy.clear();
  assert.equal(proxy.byteLength, 0);
  const off = new MediaProxy({ maxBytes: 0, fetchImpl: async () => new Response(PNG, { headers: { "content-type": "image/png" } }) });
  await off.get("https://pbs.twimg.com/a.png");
  assert.equal(off.size, 0, "a zero budget disables caching without disabling the proxy");
});

test("Bot templates resolve locally for this deployment and over HTTPS for trusted hosts", async (t) => {
  const publicDir = await mkdtemp(path.join(os.tmpdir(), "tweet-toaster-templates-"));
  t.after(() => rm(publicDir, { recursive: true, force: true }));
  await mkdir(path.join(publicDir, "templates"));
  await writeFile(path.join(publicDir, "templates", "local.txt"), "<p>LOCAL {T}</p>");
  await writeFile(path.join(publicDir, "templates", "big.txt"), "x".repeat(64 * 1024 + 1));
  t.mock.method(dns, "lookup", async () => [{ address: "93.184.216.34", family: 4 }]);
  const fetched = [];
  const fetchImpl = async (url) => { fetched.push(String(url)); return new Response("<p>REMOTE {T}</p>"); };
  const { call, poll, calls, port } = await start(t, { publicDir, fetchImpl });
  const render = async (template, headers = {}) => {
    const created = await call("/api/auto", { method: "POST", body: { tweet: STATUS_URL, translate: "译文", template }, headers });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    return poll(created.json.task_id);
  };
  for (const template of [
    "/template/local.txt", "template/local.txt", "/templates/local.txt", "templates/local.txt",
    `https://127.0.0.1:${port}/template/local.txt`, `http://127.0.0.1:${port}/templates/local.txt`
  ]) {
    assert.equal((await render(template)).state, "SUCCESS", template);
    assert.equal(calls.render.at(-1).template, "<p>LOCAL {T}</p>", template);
  }
  assert.equal((await render("https://toaster.example/template/local.txt", { "x-forwarded-host": "toaster.example" })).state, "SUCCESS");
  assert.equal(calls.render.at(-1).template, "<p>LOCAL {T}</p>", "the public name seen by the reverse proxy counts as this deployment");
  assert.deepEqual(fetched, [], "its own templates never cost a network round trip");

  // Old Bot configurations use http://; the allowed hosts are fetched over HTTPS only.
  assert.equal((await render("http://tweet.wudifeixue.com/template/matsuri.txt")).state, "SUCCESS");
  assert.deepEqual(fetched, ["https://tweet.wudifeixue.com/template/matsuri.txt"]);
  assert.equal(calls.render.at(-1).template, "<p>REMOTE {T}</p>");
  assert.equal((await render("https://x.wudifeixue.com/template/matsuri.txt")).state, "SUCCESS");
  assert.equal((await render("<b>literal {T}</b>")).state, "SUCCESS");
  assert.equal(calls.render.at(-1).template, "<b>literal {T}</b>");

  for (const [template, code] of [
    ["/template/absent.txt", "TEMPLATE_NOT_FOUND"],
    ["/../../etc/passwd.txt", "TEMPLATE_NOT_FOUND"],
    ["/templates/big.txt", "TEMPLATE_TOO_LARGE"],
    ["https://attacker.example/template/x.txt", "UNSUPPORTED_REMOTE_HOST"],
    ["https://exa mple/%zz.txt", "INVALID_REMOTE_URL"]
  ]) {
    const result = await render(template);
    assert.equal(result.state, "FAILURE", template);
    assert.equal(result.code, code, template);
  }
});

test("the legacy Bot endpoint stays lenient about logos but bounded in size", async (t) => {
  const { call, poll, calls } = await start(t);
  const render = async (extra) => {
    const created = await call("/api/auto", { method: "POST", body: { tweet: STATUS_URL, translate: "译文", ...extra } });
    assert.equal(created.status, 200, JSON.stringify(created.json));
    assert.equal((await poll(created.json.task_id)).state, "SUCCESS");
    return calls.render.at(-1);
  };
  assert.equal((await render({})).logo, "official");
  assert.equal((await render({ logo: "keke" })).logo, "keke");
  assert.equal((await render({ logo: "something-old" })).logo, "none", "an unknown logo draws none, as it always did");
  const remote = await render({ logo: "custom", customLogo: "https://attacker.example/pixel.png" });
  assert.deepEqual([remote.logo, remote.customLogo], ["none", ""], "an arbitrary address never reaches an image source");
  const inline = await render({ logo: "custom", customLogo: "data:image/png;base64,iVBORw0KGgo=" });
  assert.deepEqual([inline.logo, inline.customLogo], ["custom", "data:image/png;base64,iVBORw0KGgo="]);
  assert.equal((await render({ logo: "official", customLogo: "data:image/png;base64,iVBORw0KGgo=" })).customLogo, "");
  assert.equal((await render({ fontSize: 500 })).fontSize, 36);
  assert.equal((await render({ fontSize: 2 })).fontSize, 18);
  assert.equal((await render({ fontSize: "abc" })).fontSize, 26);

  for (const [extra, code] of [
    [{ translate: "译".repeat(300_001) }, "TRANSLATION_TOO_LARGE"],
    [{ template: "x".repeat(64 * 1024 + 1) }, "TEMPLATE_TOO_LARGE"]
  ]) {
    const response = await call("/api/auto", { method: "POST", body: { tweet: STATUS_URL, ...extra } });
    assert.equal(response.status, 413);
    assert.equal(response.json.error.code, code);
  }
  for (const body of ["[]", "null", "42", '"text"']) {
    const response = await call("/api/auto", { method: "POST", body });
    assert.equal(response.status, 400, body);
    assert.equal(response.json.error.code, "INVALID_JSON");
  }
});

test("repeated identical query results share one snapshot instead of evicting other users'", async (t) => {
  const frozen = Object.freeze(normalizedTweet());
  let fresh = false;
  const snapshots = new MemorySnapshotStore({ maxEntries: 2 });
  const { call } = await start(t, {
    snapshots,
    provider: { fetchTweet: async () => (fresh ? normalizedTweet() : frozen) }
  });
  const query = async () => (await call("/api/tweet", { method: "POST", body: { url: "minatoaqua" } })).json.snapshotId;
  const first = await query();
  assert.equal(await query(), first);
  assert.equal(await query(), first);
  assert.equal(snapshots.size, 1);
  // Mutable provider results are never assumed to be equal.
  fresh = true;
  const second = await query();
  const third = await query();
  assert.notEqual(second, first);
  assert.notEqual(third, second);
  // Once the shared snapshot has been evicted, the same data gets a new one.
  fresh = false;
  assert.equal(snapshots.has(first), false);
  const renewed = await query();
  assert.notEqual(renewed, first);
  assert.equal(await query(), renewed);
});
