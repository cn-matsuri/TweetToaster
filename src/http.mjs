// Response helpers shared by the API and the static file server.

export const SECURITY_HEADERS = Object.freeze({
  "content-security-policy": [
    "default-src 'self'",
    "img-src 'self' data: blob:",
    "script-src 'self'",
    // Template HTML is styled through style="" attributes; <style> is stripped.
    "style-src 'self' 'unsafe-inline'",
    "connect-src 'self'",
    "form-action 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'self'"
  ].join("; "),
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), geolocation=(), microphone=(), payment=(), usb=()",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "SAMEORIGIN"
});

export function httpError(message, status, code, extra) {
  return Object.assign(new Error(message), { status, code }, extra);
}

export function sendJson(response, status, value, headers = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...headers
  });
  response.end(response.req?.method === "HEAD" ? undefined : body);
}

export function sendError(response, error) {
  const declaredStatus = Number(error?.status);
  const status = declaredStatus >= 400 && declaredStatus <= 599 ? declaredStatus : 500;
  const headers = {};
  if (error?.retryAfter > 0) headers["retry-after"] = String(error.retryAfter);
  if (error?.allow) headers.allow = error.allow;
  // An oversized upload is still arriving; do not keep reading it for reuse.
  if (error?.closeConnection) headers.connection = "close";
  sendJson(response, status, {
    error: {
      code: error?.code || (status >= 500 ? "INTERNAL_ERROR" : "BAD_REQUEST"),
      message: status === declaredStatus ? error.message : "服务器暂时无法处理请求"
    }
  }, headers);
}

/**
 * Rejects browser requests made by another site. Fetch Metadata is sent by
 * every current browser and never by Bots or curl, so this cannot break an
 * API client; it only stops third-party pages from spending visitors' quota
 * or hot-linking the image proxy.
 */
export function assertNotCrossSite(request) {
  const site = request.headers["sec-fetch-site"];
  if (!site || site === "same-origin" || site === "none") return;
  throw httpError("不支持来自其他网站的请求", 403, "CROSS_SITE_REQUEST");
}
