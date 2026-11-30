import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertNotCrossSite, httpError, SECURITY_HEADERS, sendError, sendJson } from "./http.mjs";
import { ByteBudget } from "./limits.mjs";
import { tweetQueryKey, TweetProviderError } from "./provider.mjs";
import { fetchTemplate, MediaProxy, RemoteError } from "./remote.mjs";
import { MemorySnapshotStore } from "./snapshots.mjs";
import { serveStatic } from "./static.mjs";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const QUERY_BODY_BYTES = 64 * 1024;
// A custom logo travels as a data URL of up to 32 MB next to the rest of the job.
const RENDER_BODY_BYTES = 36 * 1024 * 1024;
const MAX_LOGO_CHARS = 32 * 1024 * 1024;
const MAX_TEMPLATE_CHARS = 64 * 1024;
// Thirty selectable posts at 10,000 characters each, as in validateSelection.
const MAX_TRANSLATE_CHARS = 300_000;
const LOGOS = new Set(["official", "keke", "magic", "none", "custom"]);
const CUSTOM_LOGO = /^data:image\/(?:png|jpeg|webp);base64,/i;
const LOCAL_TEMPLATE = /^(?:\/?templates?\/|\/).+\.txt$/i;
const LONG_POLL_SECONDS = 25;

async function readJson(request, { limit = QUERY_BODY_BYTES, lease } = {}) {
  const tooLarge = () => httpError("请求内容过大", 413, "PAYLOAD_TOO_LARGE", { closeConnection: true });
  // Refuse a declared oversize before buffering any of it.
  if (Number(request.headers["content-length"]) > limit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    if (lease && !lease.add(chunk.length)) {
      throw httpError("服务器正在处理较多大型请求，请稍后重试", 503, "SERVER_BUSY", { closeConnection: true, retryAfter: 5 });
    }
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks, size).toString("utf8") || "{}");
  } catch {
    throw httpError("请求 JSON 格式无效", 400, "INVALID_JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw httpError("请求 JSON 格式无效：需要一个对象", 400, "INVALID_JSON");
  }
  return value;
}

async function readLocalTemplate(value, publicDir, signal, maxBytes = MAX_TEMPLATE_CHARS) {
  signal?.throwIfAborted();
  const relative = value.replace(/^\/+/, "");
  const root = `${path.resolve(publicDir)}${path.sep}`;
  const candidates = [relative];
  if (/^template\//i.test(relative)) candidates.push(relative.replace(/^template\//i, "templates/"));
  const paths = candidates.map((candidate) => path.resolve(publicDir, candidate));
  if (paths.some((filePath) => !filePath.startsWith(root))) {
    throw httpError("模板路径无效", 400, "TEMPLATE_NOT_FOUND");
  }
  let filePath;
  let info;
  for (const candidate of paths) {
    signal?.throwIfAborted();
    try {
      const candidateInfo = await stat(candidate);
      if (candidateInfo.isFile()) {
        filePath = candidate;
        info = candidateInfo;
        break;
      }
    } catch {
      // Try the bundled plural /templates path after the legacy mount path.
    }
  }
  if (!filePath) throw httpError("模板不存在", 400, "TEMPLATE_NOT_FOUND");
  if (info.size > maxBytes) throw httpError("模板文件过大", 413, "TEMPLATE_TOO_LARGE");
  signal?.throwIfAborted();
  return readFile(filePath, { encoding: "utf8", signal });
}

function validateAutoEvent(event) {
  if (typeof event.tweet !== "string") throw new TweetProviderError("缺少 tweet 输入", { status: 400, code: "INVALID_INPUT" });
  const translate = typeof event.translate === "string" ? event.translate : "";
  if (translate.length > MAX_TRANSLATE_CHARS) {
    throw new TweetProviderError("翻译内容过长", { status: 413, code: "TRANSLATION_TOO_LARGE" });
  }
  const template = typeof event.template === "string" ? event.template : "";
  if (template.length > MAX_TEMPLATE_CHARS) {
    throw new TweetProviderError("模板文件过大", { status: 413, code: "TEMPLATE_TOO_LARGE" });
  }
  const customLogo = typeof event.customLogo === "string" ? event.customLogo : "";
  if (customLogo.length > MAX_LOGO_CHARS) {
    throw new TweetProviderError("Logo 的临时出图数据过大", { status: 413, code: "LOGO_TOO_LARGE" });
  }
  return {
    tweet: event.tweet,
    translate,
    template,
    noLikes: Boolean(event.noLikes),
    logo: typeof event.logo === "string" ? event.logo : "official",
    customLogo,
    fontSize: Math.min(36, Math.max(18, Number(event.fontSize) || 26)),
    timeZone: validateTimeZone(event.timeZone),
    language: validateLanguage(event.language),
    selection: validateSelection(event.selection, { optional: true })
  };
}

// The legacy Bot protocol never rejected a logo it did not know; it simply
// drew none. Keep that, but never let an arbitrary string reach an <img src>.
function lenientLogo(event) {
  if (!LOGOS.has(event.logo) || (event.logo === "custom" && !CUSTOM_LOGO.test(event.customLogo))) {
    event.logo = "none";
  }
  if (event.logo !== "custom") event.customLogo = "";
  return event;
}

function validateLanguage(value) {
  // Existing Bot clients keep their original Chinese card labels and dates.
  if (value == null) return "zh";
  if (value === "zh" || value === "en") return value;
  throw new TweetProviderError("界面语言无效，请选择 EN 或中文", { status: 400, code: "INVALID_LANGUAGE" });
}

function validateTimeZone(value) {
  if (value == null || value === "") return undefined;
  if (typeof value === "string" && value.length <= 100) {
    try {
      return new Intl.DateTimeFormat("en", { timeZone: value }).resolvedOptions().timeZone;
    } catch {
      // Reject unsupported zones before queuing an expensive render job.
    }
  }
  throw new TweetProviderError("时区无效，请刷新页面后重试", { status: 400, code: "INVALID_TIME_ZONE" });
}

function validateSelection(value, { optional = false } = {}) {
  if (value == null && optional) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > 30) {
    throw new TweetProviderError("请至少选择一条、最多选择 30 条推文", { status: 400, code: "INVALID_SELECTION" });
  }
  const seen = new Set();
  return value.map((item) => {
    const id = String(item?.id || "");
    const translation = typeof item?.translation === "string" ? item.translation : "";
    if (!/^\d{2,20}$/.test(id) || seen.has(id) || translation.length > 10000) {
      throw new TweetProviderError("选中的推文或翻译内容无效", { status: 400, code: "INVALID_SELECTION" });
    }
    seen.add(id);
    return { id, translation };
  });
}

function validateRenderEvent(event) {
  const normalized = validateAutoEvent(event);
  normalized.selection = validateSelection(event.selection);
  if (event.snapshotId != null) {
    if (typeof event.snapshotId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.snapshotId)) {
      throw new TweetProviderError("查询快照标识无效，请重新查询", { status: 400, code: "INVALID_SNAPSHOT" });
    }
    normalized.snapshotId = event.snapshotId.toLowerCase();
  }
  if (!LOGOS.has(normalized.logo)) {
    throw new TweetProviderError("Logo 选项无效", { status: 400, code: "INVALID_LOGO" });
  }
  if (normalized.logo === "custom" && !CUSTOM_LOGO.test(normalized.customLogo)) {
    throw new TweetProviderError("自定义 Logo 仅支持 PNG、JPEG 或 WebP", { status: 400, code: "INVALID_LOGO" });
  }
  if (normalized.logo !== "custom") normalized.customLogo = "";
  return normalized;
}

function queryKey(input) {
  try {
    return tweetQueryKey(input);
  } catch {
    return null;
  }
}

function validateSnapshotSource(data, input) {
  const key = queryKey(input);
  const sources = [data.query?.canonicalUrl, data.canonicalUrl].map(queryKey).filter(Boolean);
  if (!key || !sources.includes(key)) {
    throw new TweetProviderError("查询快照与当前推文不匹配，请重新查询", { status: 409, code: "SNAPSHOT_MISMATCH" });
  }
}

function validateSelectedTweets(data, selection) {
  if (!selection) return;
  const available = new Set(data.tweets.map((tweet) => String(tweet.id)));
  if (selection.some((item) => !available.has(item.id))) {
    throw new TweetProviderError("部分选中的推文已不在当前结果中；请先复制保存翻译，再重新查询", {
      status: 409, code: "SELECTION_NOT_FOUND"
    });
  }
}

// The names this deployment answers to, as the client and any proxy saw them.
function requestHosts(request) {
  return new Set([request.headers.host, request.headers["x-forwarded-host"]]
    .flatMap((value) => String(value || "").split(","))
    .map((host) => host.trim().toLowerCase())
    .filter(Boolean));
}

async function resolveTemplate(value, { fetchImpl, publicDir, signal, selfHosts = new Set() }) {
  signal?.throwIfAborted();
  if (/^https?:\/\//i.test(value)) {
    let url;
    let pathname;
    try {
      url = new URL(value);
      pathname = decodeURIComponent(url.pathname);
    } catch {
      throw new RemoteError("无效的远程地址", { status: 400, code: "INVALID_REMOTE_URL" });
    }
    // A Bot configured with this deployment's own address reads the bundled
    // file directly instead of looping back out through the public internet.
    if (selfHosts.has(url.host.toLowerCase()) && LOCAL_TEMPLATE.test(pathname)) {
      return readLocalTemplate(pathname, publicDir, signal);
    }
    // Old Bot configurations still say http://; every allowed host serves HTTPS.
    url.protocol = "https:";
    return fetchTemplate(url.href, { fetchImpl, signal });
  }
  if (LOCAL_TEMPLATE.test(value)) return readLocalTemplate(value, publicDir, signal);
  return value;
}

async function whileConnected(response, work) {
  const controller = new AbortController();
  const disconnect = () => {
    if (!response.writableEnded) controller.abort(new Error("客户端已断开连接"));
  };
  response.once("close", disconnect);
  try {
    if (response.destroyed) disconnect();
    controller.signal.throwIfAborted();
    return await work(controller.signal);
  } finally {
    response.removeListener("close", disconnect);
  }
}

export function createTweetToasterServer({
  provider,
  jobs,
  renderBot,
  publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../Matsuri_translation/frontend"),
  cacheDir = path.join(publicDir, "cache"),
  fetchImpl = globalThis.fetch,
  snapshots = new MemorySnapshotStore(),
  media = new MediaProxy({ fetchImpl }),
  // Per-client rate limits (a ClientLimits). Left out, nothing is rate limited.
  limits = null,
  // Bytes of request bodies that may be held by reads and queued jobs at once.
  bodyBudget = new ByteBudget(128 * 1024 * 1024)
}) {
  if (!provider || !jobs || !renderBot) throw new Error("provider、jobs 和 renderBot 均为必填项");

  // The caching provider answers repeats with the same frozen object. Reusing
  // its snapshot keeps a burst of identical queries from evicting other users'.
  const knownSnapshots = new WeakMap();
  const snapshotFor = (data) => {
    const known = data && typeof data === "object" ? knownSnapshots.get(data) : undefined;
    if (known && snapshots.has?.(known)) return known;
    const id = snapshots.add(data);
    if (Object.isFrozen(data)) knownSnapshots.set(data, id);
    return id;
  };

  async function handle(request, response) {
    const { method } = request;
    if (method !== "GET" && method !== "HEAD" && method !== "POST") {
      throw httpError("不支持的请求方法", 405, "METHOD_NOT_ALLOWED", { allow: "GET, HEAD, POST" });
    }
    const reading = method !== "POST";
    // Route only origin-form targets. Left to new URL(), "//host/x" names
    // another authority and "//[" throws, which must never escape a handler.
    const target = String(request.url || "/");
    if (!target.startsWith("/")) throw httpError("请求路径无效", 400, "BAD_REQUEST");
    let requestUrl;
    try {
      requestUrl = new URL(target.replace(/^\/+/, "/"), "http://localhost");
    } catch {
      throw httpError("请求路径无效", 400, "BAD_REQUEST");
    }
    const { pathname } = requestUrl;

    if (reading && pathname === "/api/health") {
      return sendJson(response, 200, { status: "ok", version: VERSION });
    }

    if (method === "POST" && pathname === "/api/tweet") {
      assertNotCrossSite(request);
      limits?.consume("query", limits.identify(request));
      const body = await readJson(request);
      const data = await whileConnected(response, (signal) => provider.fetchTweet(body.url ?? body.input, { signal }));
      if (response.destroyed) return;
      return sendJson(response, 200, { ...data, snapshotId: snapshotFor(data) });
    }

    if (method === "POST" && (pathname === "/api/auto" || pathname === "/api/render")) {
      assertNotCrossSite(request);
      const client = limits?.identify(request) ?? null;
      limits?.consume("render", client);
      // The body stays in memory until its job has finished, so it is charged
      // against a shared budget from the first byte until the job settles.
      const lease = bodyBudget.lease();
      let admitted = false;
      try {
        const body = await readJson(request, { limit: RENDER_BODY_BYTES, lease });
        const browser = pathname === "/api/render";
        const event = browser ? validateRenderEvent(body) : lenientLogo(validateAutoEvent(body));
        // Capture a private data copy before admission. Cache eviction while a
        // job waits must not change the exact preview it was asked to export.
        const snapshot = browser && event.snapshotId ? snapshots.get(event.snapshotId) : null;
        if (browser && event.snapshotId && !snapshot) {
          throw new TweetProviderError("查询快照已过期；请先复制保存翻译，再重新查询后下载", {
            status: 409, code: "SNAPSHOT_EXPIRED"
          });
        }
        if (snapshot) {
          validateSnapshotSource(snapshot, event.tweet);
          validateSelectedTweets(snapshot, event.selection);
        }
        const selfHosts = requestHosts(request);
        const taskId = jobs.add(async ({ signal }) => {
          const data = snapshot || await provider.fetchTweet(event.tweet, { signal });
          validateSelectedTweets(data, event.selection);
          const template = await resolveTemplate(event.template, { fetchImpl, publicDir, signal, selfHosts });
          signal.throwIfAborted();
          return renderBot({ data, ...event, template }, { signal });
        }, { owner: client, onSettle: lease.release });
        admitted = true;
        return sendJson(response, 200, { task_id: taskId });
      } finally {
        if (!admitted) lease.release();
      }
    }

    if (method === "POST" && pathname === "/api/tasks") {
      assertNotCrossSite(request);
      const client = limits?.identify(request) ?? null;
      limits?.consume("query", client);
      const body = await readJson(request);
      const taskId = jobs.add(
        async ({ signal }) => JSON.stringify(await provider.fetchTweet(body.url, { signal })),
        { owner: client }
      );
      return sendJson(response, 200, { task_id: taskId });
    }

    if (reading && pathname.startsWith("/api/get_task=")) {
      const taskId = pathname.slice("/api/get_task=".length);
      // Optional long poll: ?wait=<seconds> answers the moment the job ends,
      // instead of the client asking again several times a second.
      const wait = Math.min(LONG_POLL_SECONDS, Number(requestUrl.searchParams.get("wait")) || 0);
      if (wait > 0 && typeof jobs.wait === "function") {
        await whileConnected(response, (signal) => jobs.wait(taskId, wait * 1000, { signal }));
        if (response.destroyed) return;
      }
      const task = jobs.get(taskId);
      return sendJson(response, 200, {
        task_id: taskId,
        state: task.state,
        result: task.result,
        error: task.error || undefined,
        code: task.code || undefined
      });
    }

    if (reading && pathname === "/api/media") {
      assertNotCrossSite(request);
      limits?.consume("media", limits.identify(request));
      const remote = requestUrl.searchParams.get("url") || "";
      const image = await whileConnected(response, (signal) => media.get(remote, { signal }));
      if (response.destroyed) return;
      response.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": image.contentType,
        "content-length": image.bytes.length,
        "cache-control": image.cacheControl,
        "cross-origin-resource-policy": "same-origin"
      });
      return response.end(method === "HEAD" ? undefined : image.bytes);
    }

    if (reading) {
      // Generated PNGs may show unpublished translations; keep them out of shared caches.
      if (pathname.startsWith("/cache/") &&
          await serveStatic(request, response, cacheDir, pathname.slice("/cache".length), { cacheControl: "private, no-store" })) {
        return;
      }
      if (pathname.startsWith("/template/") &&
          await serveStatic(request, response, path.join(publicDir, "templates"), pathname.slice("/template".length))) {
        return;
      }
      if (await serveStatic(request, response, publicDir, pathname)) return;
    }

    throw httpError("接口不存在", 404, "NOT_FOUND");
  }

  const server = http.createServer((request, response) => {
    // Every failure, synchronous or not, ends here: an unhandled rejection in
    // a request handler would take the whole process down.
    handle(request, response).catch((error) => {
      if (response.destroyed || response.writableEnded) return;
      const status = Number(error?.status);
      if (!(status >= 400 && status < 500)) {
        // Expected upstream trouble is one line; only real bugs get a stack.
        console.error(status ? `${request.method} ${request.url}: ${error.code || status} ${error.message}` : error);
      }
      if (response.headersSent) return response.destroy();
      sendError(response, error);
    });
  });
  // Headers must arrive promptly; a body may take the default five minutes,
  // because a large logo over a slow mobile uplink legitimately does.
  // keepAliveTimeout outlasts the idle timeout of common reverse proxies, so
  // they never reuse a socket this server has just closed.
  server.headersTimeout = 20_000;
  server.keepAliveTimeout = 65_000;
  server.once("close", () => snapshots.close());
  return server;
}
