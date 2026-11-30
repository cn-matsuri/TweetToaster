import dns from "node:dns/promises";
import { performance } from "node:perf_hooks";
import { Semaphore, SharedFlights } from "./limits.mjs";
import { isPrivateHostname } from "./provider.mjs";
import { cancelResponseBody, readLimitedBody, requestScope } from "./request.mjs";

const IMAGE_HOSTS = new Set([
  "pbs.twimg.com",
  "video.twimg.com",
  "abs.twimg.com",
  "img.youtube.com",
  "i.ytimg.com"
]);
// Raster formats only: a proxied SVG would be a same-origin document.
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif"]);
const DEFAULT_TEMPLATE_HOSTS = "x.wudifeixue.com,tweet.wudifeixue.com,raw.githubusercontent.com";
const TEMPLATE_HOSTS = new Set((process.env.TEMPLATE_ALLOWED_HOSTS || DEFAULT_TEMPLATE_HOSTS)
  .split(",").map((host) => host.trim().toLowerCase()).filter(Boolean));

// Every failure names its cause and HTTP status. Without one, a bad `url`
// parameter or a deleted avatar would surface as a logged 500.
export class RemoteError extends Error {
  constructor(message, { status = 502, code = "REMOTE_FETCH_FAILED" } = {}) {
    super(message);
    this.name = "RemoteError";
    this.status = status;
    this.code = code;
  }
}

function classify(error, { timedOut, timeoutMessage }) {
  if (error instanceof RemoteError) return error;
  if (timedOut) {
    const timeout = new RemoteError(timeoutMessage, { status: 504, code: "REMOTE_TIMEOUT" });
    timeout.name = "TimeoutError";
    return timeout;
  }
  if (error?.code === "REMOTE_BODY_TOO_LARGE") return new RemoteError(error.message, { status: 502, code: error.code });
  const wrapped = new RemoteError("无法连接远程地址", { status: 502, code: "REMOTE_FETCH_FAILED" });
  wrapped.cause = error;
  return wrapped;
}

async function assertPublicUrl(value, { imageOnly = false, allowedTemplateHosts = TEMPLATE_HOSTS, signal } = {}) {
  signal?.throwIfAborted();
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new RemoteError("无效的远程地址", { status: 400, code: "INVALID_REMOTE_URL" });
  }
  if (url.protocol !== "https:") throw new RemoteError("远程地址必须使用 HTTPS", { status: 400, code: "INVALID_REMOTE_URL" });
  if (url.username || url.password || url.port) {
    throw new RemoteError("无效的远程地址", { status: 400, code: "INVALID_REMOTE_URL" });
  }
  if (imageOnly) {
    if (!IMAGE_HOSTS.has(url.hostname)) throw new RemoteError("不支持的图片来源", { status: 400, code: "UNSUPPORTED_REMOTE_HOST" });
  } else {
    if (!allowedTemplateHosts.has(url.hostname.toLowerCase())) {
      throw new RemoteError("不支持的模板来源", { status: 400, code: "UNSUPPORTED_REMOTE_HOST" });
    }
    // OS lookup is not cancellable. Await it rather than orphaning work with a
    // Promise.race, and never start the download if its deadline passed meanwhile.
    const addresses = await dns.lookup(url.hostname, { all: true });
    signal?.throwIfAborted();
    if (addresses.some(({ address }) => isPrivateHostname(address))) {
      throw new RemoteError("不允许访问内网地址", { status: 400, code: "UNSUPPORTED_REMOTE_HOST" });
    }
  }
  return url;
}

export async function fetchTemplate(value, { fetchImpl = globalThis.fetch, maxBytes = 64 * 1024, allowedTemplateHosts, signal } = {}) {
  const timeoutMessage = "模板下载超时";
  const scope = requestScope({ signal, timeoutMs: 10000, timeoutMessage });
  let response;
  try {
    const url = await assertPublicUrl(value, { allowedTemplateHosts, signal: scope.signal });
    scope.signal.throwIfAborted();
    response = await fetchImpl(url, { signal: scope.signal, redirect: "error" });
    scope.signal.throwIfAborted();
    if (!response.ok) {
      throw new RemoteError(`模板下载失败 (${response.status})`, {
        status: response.status === 404 ? 404 : 502, code: "TEMPLATE_FETCH_FAILED"
      });
    }
    return (await readLimitedBody(response, maxBytes, { signal: scope.signal })).toString("utf8");
  } catch (error) {
    const timedOut = scope.signal.aborted && !signal?.aborted;
    scope.abort(error);
    signal?.throwIfAborted();
    throw classify(error, { timedOut, timeoutMessage });
  } finally {
    await cancelResponseBody(response);
    scope.dispose();
  }
}

export async function fetchImage(value, { fetchImpl = globalThis.fetch, maxBytes = 12 * 1024 * 1024, signal } = {}) {
  const timeoutMessage = "图片下载超时";
  const scope = requestScope({ signal, timeoutMs: 15000, timeoutMessage });
  let response;
  try {
    let url = await assertPublicUrl(value, { imageOnly: true, signal: scope.signal });
    // Follow redirects by hand so that every hop stays on the image allowlist.
    for (let hop = 0; ; hop += 1) {
      scope.signal.throwIfAborted();
      response = await fetchImpl(url, { signal: scope.signal, redirect: "manual" });
      scope.signal.throwIfAborted();
      const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (!location) break;
      if (hop >= 3) throw new RemoteError("图片重定向次数过多", { status: 502, code: "REMOTE_FETCH_FAILED" });
      await cancelResponseBody(response);
      response = undefined;
      url = await assertPublicUrl(new URL(location, url).href, { imageOnly: true, signal: scope.signal });
    }
    if (!response.ok) {
      throw new RemoteError(`图片下载失败 (${response.status})`, {
        status: response.status === 404 ? 404 : 502, code: "REMOTE_FETCH_FAILED"
      });
    }
    const contentType = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (!IMAGE_TYPES.has(contentType)) throw new RemoteError("远程内容不是图片", { status: 502, code: "REMOTE_NOT_IMAGE" });
    const bytes = await readLimitedBody(response, maxBytes, { signal: scope.signal });
    return { bytes, contentType, cacheControl: "public, max-age=86400" };
  } catch (error) {
    const timedOut = scope.signal.aborted && !signal?.aborted;
    scope.abort(error);
    signal?.throwIfAborted();
    throw classify(error, { timedOut, timeoutMessage });
  } finally {
    await cancelResponseBody(response);
    scope.dispose();
  }
}

/**
 * The image proxy behind /api/media. A preview and its export request the
 * same avatars and photos seconds apart, and one popular post is viewed by
 * many people at once: identical requests share a download, recent images are
 * kept in a bounded LRU, and upstream concurrency has a hard ceiling.
 */
export class MediaProxy {
  #entries = new Map();
  #bytes = 0;
  #flights = new SharedFlights();

  constructor({
    fetchImpl = globalThis.fetch, maxBytes = 64 * 1024 * 1024, maxEntryBytes = 4 * 1024 * 1024,
    ttlMs = 60 * 60 * 1000, maxConcurrent = 16, maxQueue = 128, now = () => performance.now()
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
    this.ttlMs = ttlMs;
    this.now = now;
    this.gate = new Semaphore(maxConcurrent, {
      maxQueue,
      busy: () => new RemoteError("图片代理繁忙，请稍后重试", { status: 503, code: "SERVER_BUSY" })
    });
  }

  get size() { return this.#entries.size; }
  get byteLength() { return this.#bytes; }

  async get(value, { signal } = {}) {
    signal?.throwIfAborted();
    const cached = this.#entries.get(value);
    if (cached) {
      this.#entries.delete(value);
      if (cached.expiresAt > this.now()) {
        this.#entries.set(value, cached); // Most recently used moves to the end.
        return cached.image;
      }
      this.#bytes -= cached.image.bytes.length;
    }
    return this.#flights.run(value, async (shared) => {
      const image = await this.gate.run(() => fetchImage(value, { fetchImpl: this.fetchImpl, signal: shared }), { signal: shared });
      this.#store(value, image);
      return image;
    }, { signal });
  }

  #store(key, image) {
    const size = image.bytes.length;
    if (this.maxBytes <= 0 || size > this.maxEntryBytes || size > this.maxBytes) return;
    const previous = this.#entries.get(key);
    if (previous) {
      this.#bytes -= previous.image.bytes.length;
      this.#entries.delete(key);
    }
    while (this.#bytes + size > this.maxBytes) {
      const [oldestKey, oldest] = this.#entries.entries().next().value;
      this.#bytes -= oldest.image.bytes.length;
      this.#entries.delete(oldestKey);
    }
    this.#entries.set(key, { image, expiresAt: this.now() + this.ttlMs });
    this.#bytes += size;
  }

  clear() {
    this.#entries.clear();
    this.#bytes = 0;
  }
}
