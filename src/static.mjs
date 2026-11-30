import { open } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream";
import { httpError, SECURITY_HEADERS } from "./http.mjs";

const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/plain; charset=utf-8"],
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".svg", "image/svg+xml"],
  [".ico", "image/x-icon"]
]);

const IMAGE_TYPES = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".ico"]);

// Code and catalogues are not fingerprinted, so they revalidate on every load
// (a cheap 304). Bundled artwork changes only with a release.
function defaultCacheControl(extension) {
  return IMAGE_TYPES.has(extension) ? "public, max-age=86400" : "no-cache";
}

function notModified(request, etag, mtimeMs) {
  const candidates = request.headers["if-none-match"];
  if (candidates) {
    return candidates.split(",").some((value) => {
      const candidate = value.trim();
      return candidate === "*" || candidate.replace(/^W\//, "") === etag.replace(/^W\//, "");
    });
  }
  const since = Date.parse(request.headers["if-modified-since"] || "");
  return Number.isFinite(since) && Math.floor(mtimeMs / 1000) * 1000 <= since;
}

/**
 * Serves one file from `root`. Resolves to false when the path does not name
 * a readable file there, so the caller can fall through to the next route.
 */
export async function serveStatic(request, response, root, requestPath, { cacheControl } = {}) {
  let decoded;
  try {
    decoded = decodeURIComponent(requestPath);
  } catch {
    throw httpError("请求路径无效", 400, "BAD_REQUEST");
  }
  if (decoded.includes("\0")) throw httpError("请求路径无效", 400, "BAD_REQUEST");
  const relative = decoded === "/" || decoded === "" ? "index.html" : decoded.replace(/^\/+/, "");
  const base = path.resolve(root);
  const filePath = path.resolve(base, relative);
  if (!filePath.startsWith(`${base}${path.sep}`)) return false;

  // Hold the file open from stat to stream. A cached PNG pruned in between
  // then ends as a clean 404, never as an unhandled stream error.
  let handle;
  let info;
  try {
    handle = await open(filePath, "r");
    info = await handle.stat();
  } catch {
    await handle?.close().catch(() => {});
    return false;
  }
  if (!info.isFile()) {
    await handle.close().catch(() => {});
    return false;
  }

  // From here the open handle has exactly one owner: this function, until a
  // stream takes it over. A client may disconnect at any point, and
  // pipeline() throws synchronously when asked to write to a response that is
  // already gone, so every exit must either hand the handle on or close it.
  let stream;
  try {
    const extension = path.extname(filePath).toLowerCase();
    const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
    const headers = {
      ...SECURITY_HEADERS,
      "cache-control": cacheControl || defaultCacheControl(extension),
      etag,
      "last-modified": new Date(info.mtimeMs).toUTCString()
    };
    if (response.destroyed) return true;
    if (notModified(request, etag, info.mtimeMs)) {
      response.writeHead(304, headers).end();
      return true;
    }
    headers["content-type"] = MIME.get(extension) || "application/octet-stream";
    headers["content-length"] = info.size;
    response.writeHead(200, headers);
    if (request.method === "HEAD") {
      response.end();
      return true;
    }
    stream = handle.createReadStream();
    // pipeline() destroys both ends on failure or client disconnect.
    pipeline(stream, response, () => {});
    return true;
  } catch (error) {
    stream?.destroy();
    stream = undefined;
    if (!response.destroyed) throw error;
    return true; // Nobody is left to answer.
  } finally {
    if (!stream) await handle.close().catch(() => {});
  }
}
