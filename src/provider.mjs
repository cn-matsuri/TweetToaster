import { BlockList, isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { Semaphore, SharedFlights } from "./limits.mjs";
import { cancelResponseBody, readLimitedBody, requestScope } from "./request.mjs";

const PRIVATE_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16], ["224.0.0.0", 4], ["240.0.0.0", 4]
]) PRIVATE_ADDRESSES.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]]) {
  PRIVATE_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

export class TweetProviderError extends Error {
  constructor(message, { status = 502, code = "PROVIDER_ERROR" } = {}) {
    super(message);
    this.name = "TweetProviderError";
    this.status = status;
    this.code = code;
  }
}

const SERVICE_HOST = "(?:www\\.|mobile\\.|m\\.)?(?:x\\.com|twitter\\.com|fixupx\\.com|fxtwitter\\.com|vxtwitter\\.com|fixvx\\.com)";
// x.com/i/web/status/<id> is what the apps hand out when the author is unknown.
const STATUS_URL = new RegExp(`^(?:https?://)?${SERVICE_HOST}/((?:i/web|[^/?#]+))/status(?:es)?/(\\d{1,20})(?:[/?#].*)?$`, "i");
const PROFILE_URL = new RegExp(`^(?:https?://)?${SERVICE_HOST}/@?([A-Za-z0-9_]{1,15})(?:[/?#].*)?$`, "i");
const HANDLE = /^@?([A-Za-z0-9_]{1,15})$/;
// "看看这条 https://x.com/…，很有趣": share sheets and chats wrap the link in a
// sentence. The link must start its own token, so a look-alike host or another
// site's path that merely contains "x.com/" is never picked up.
const URL_IN_TEXT = new RegExp(`(?<![A-Za-z0-9_./-])(?:https?://)?${SERVICE_HOST}/[A-Za-z0-9_@/?&=%.~+#:-]+`, "i");
const RESERVED_PROFILE_PATHS = new Set(["compose", "explore", "home", "i", "intent", "messages", "notifications", "search", "settings"]);

function parseExactInput(input) {
  const statusMatch = input.match(STATUS_URL);
  if (statusMatch) {
    const screenName = statusMatch[1].toLowerCase() === "i/web" ? "i" : statusMatch[1];
    return {
      kind: "status",
      id: statusMatch[2],
      screenName,
      canonicalUrl: `https://x.com/${screenName}/status/${statusMatch[2]}`
    };
  }

  // A malformed post link is a mistake to report, not a request for the
  // author's whole timeline.
  if (/\/status(?:es)?(?:\/|$)/i.test(input)) return null;
  const profileMatch = input.match(PROFILE_URL) || input.match(HANDLE);
  const screenName = profileMatch?.[1];
  if (screenName && !RESERVED_PROFILE_PATHS.has(screenName.toLowerCase())) {
    return {
      kind: "profile",
      id: null,
      screenName,
      canonicalUrl: `https://x.com/${screenName}`
    };
  }
  return null;
}

export function parseTweetInput(value) {
  if (typeof value !== "string" || value.length > 2048) {
    throw new TweetProviderError("请输入 X 用户名、主页或推文链接", { status: 400, code: "INVALID_INPUT" });
  }
  const input = value.trim();
  const embedded = input.match(URL_IN_TEXT)?.[0].replace(/[.~+#:?&=-]+$/, "");
  const parsed = parseExactInput(input) || (embedded && embedded !== input ? parseExactInput(embedded) : null);
  if (parsed) return parsed;
  throw new TweetProviderError("请输入 @用户名、X 主页，或具体推文链接；https:// 可以省略", {
    status: 400,
    code: "INVALID_INPUT"
  });
}

/** Two inputs with the same key name the same upstream resource. */
export function tweetQueryKey(input) {
  const query = typeof input === "string" ? parseTweetInput(input) : input;
  return query.kind === "status" ? `status:${query.id}` : `profile:${query.screenName.toLowerCase()}`;
}

export function parseTweetUrl(value) {
  const parsed = parseTweetInput(value);
  if (parsed.kind !== "status") {
    throw new TweetProviderError("这里需要具体推文链接", { status: 400, code: "INVALID_URL" });
  }
  return parsed;
}

function numberOrZero(value) {
  return Number.isFinite(Number(value)) ? Number(value) : 0;
}

function normalizeMedia(media = {}) {
  const items = Array.isArray(media.all)
    ? media.all
    : [...(media.photos || []), ...(media.videos || [])];
  return items.slice(0, 4).map((item) => ({
    type: item.type || "photo",
    url: item.type === "video" || item.type === "gif"
      ? (item.thumbnail_url || item.url)
      : item.url,
    width: numberOrZero(item.width),
    height: numberOrZero(item.height),
    alt: item.altText || ""
  })).filter((item) => typeof item.url === "string" && item.url.startsWith("https://"));
}

function normalizeAuthor(author = {}) {
  return {
    name: author.name || author.screen_name || "未知用户",
    screenName: author.screen_name || "unknown",
    avatarUrl: author.avatar_url || "",
    verified: Boolean(author.verification?.verified || author.verification?.type)
  };
}

export function normalizeStatus(status, focalId = "", relation = "context") {
  if (!status || status.type === "tombstone" || !status.id) return null;
  const replyingTo = typeof status.replying_to === "object"
    ? status.replying_to?.screen_name
    : status.replying_to;
  const replyingToStatusId = typeof status.replying_to === "object"
    ? status.replying_to?.status
    : status.replying_to_status;
  return {
    id: String(status.id),
    url: status.url || `https://x.com/i/status/${status.id}`,
    focal: String(status.id) === String(focalId),
    relation: String(status.id) === String(focalId) ? "target" : relation,
    text: status.text || status.raw_text?.text || "",
    lang: status.lang || null,
    createdAt: status.created_at || null,
    author: normalizeAuthor(status.author),
    counts: {
      replies: numberOrZero(status.replies),
      reposts: numberOrZero(status.reposts),
      likes: numberOrZero(status.likes),
      views: status.views == null ? null : numberOrZero(status.views)
    },
    media: normalizeMedia(status.media),
    quote: status.quote ? normalizeStatus(status.quote, "", "quote") : null,
    replyingTo: replyingTo || null,
    replyingToStatusId: replyingToStatusId ? String(replyingToStatusId) : null
  };
}

function uniqueStatuses(statuses) {
  const seen = new Set();
  return statuses.filter((status) => {
    if (!status || seen.has(status.id)) return false;
    seen.add(status.id);
    return true;
  });
}

function chronological(statuses) {
  return [...statuses].sort((a, b) => {
    const ta = a.createdAt ? Date.parse(a.createdAt) : 0;
    const tb = b.createdAt ? Date.parse(b.createdAt) : 0;
    return ta - tb;
  });
}

function assertStatusPayload(payload) {
  if (!payload || payload.code !== 200 || !payload.status) {
    const message = payload?.message || "推文不存在、已删除或暂时无法读取";
    throw new TweetProviderError(message, { status: 404, code: "TWEET_NOT_FOUND" });
  }
}

export function normalizeProviderResponse(payload, parsed) {
  assertStatusPayload(payload);
  const thread = Array.isArray(payload.thread) ? payload.thread : [];
  const normalized = chronological(uniqueStatuses([
    ...thread.map((item) => normalizeStatus(item, parsed.id, "context")),
    normalizeStatus(payload.status, parsed.id, "context")
  ]));
  const focalIndex = normalized.findIndex((item) => item.focal);
  return {
    id: parsed.id,
    canonicalUrl: payload.status.url || parsed.canonicalUrl,
    mode: "conversation",
    query: { kind: "status", screenName: parsed.screenName, canonicalUrl: parsed.canonicalUrl },
    focalIndex: focalIndex >= 0 ? focalIndex : Math.max(0, normalized.length - 1),
    tweets: normalized
  };
}

export function normalizeConversationResponse(payload, parsed, { maxReplies = 20 } = {}) {
  assertStatusPayload(payload);
  const thread = Array.isArray(payload.thread) ? payload.thread : [];
  const replies = Array.isArray(payload.replies) ? payload.replies : [];
  const context = chronological(uniqueStatuses([
    ...thread.map((item) => normalizeStatus(item, parsed.id, "context")),
    normalizeStatus(payload.status, parsed.id, "context")
  ]));
  const seen = new Set(context.map((tweet) => tweet.id));
  const normalizedReplies = uniqueStatuses(replies
    .map((item) => normalizeStatus(item, parsed.id, "reply")))
    .filter((item) => item && !seen.has(item.id))
    .slice(0, maxReplies);
  const tweets = [...context, ...normalizedReplies];
  const focalIndex = tweets.findIndex((item) => item.focal);
  return {
    id: parsed.id,
    canonicalUrl: payload.status.url || parsed.canonicalUrl,
    mode: "conversation",
    query: { kind: "status", screenName: parsed.screenName, canonicalUrl: parsed.canonicalUrl },
    focalIndex: focalIndex >= 0 ? focalIndex : 0,
    tweets
  };
}

function flattenTimelineResults(results) {
  return results.flatMap((item) => {
    if (!item || item.type === "tombstone") return [];
    if (item.type !== "thread") return [item];
    if (Array.isArray(item.statuses)) return item.statuses;
    return [...(Array.isArray(item.thread) ? item.thread : []), item.status].filter(Boolean);
  });
}

export function normalizeTimelineResponse(payload, parsed, { maxStatuses = 12 } = {}) {
  const results = Array.isArray(payload?.results) ? flattenTimelineResults(payload.results) : [];
  // Profile feeds include reposts and thread context authored by other users.
  // Match the actual author, not reposted_by or the URL. Filter before deduping
  // and limiting so those entries cannot hide the requested user's own posts.
  // Quotes stay nested inside their author's post; conversations are separate.
  const handle = parsed.screenName.toLowerCase();
  const ownPosts = results.filter((item) => item?.type !== "tombstone" &&
    typeof item?.author?.screen_name === "string" && item.author.screen_name.toLowerCase() === handle);
  const raw = uniqueStatuses(ownPosts.map((item) => item?.id ? { id: String(item.id), raw: item } : null))
    .map((item) => item.raw)
    .slice(0, maxStatuses);
  if (payload?.code !== 200 || !raw.length) {
    const message = payload?.code === 200
      ? "该主页近期内容中没有可读取的本人推文，请尝试具体推文链接"
      : payload?.message || "该主页暂时没有可读取的公开推文";
    throw new TweetProviderError(message, {
      status: 404,
      code: "TIMELINE_NOT_FOUND"
    });
  }
  const focalId = String(raw[0].id);
  const tweets = raw.map((item) => normalizeStatus(item, focalId, "timeline")).filter(Boolean);
  return {
    id: focalId,
    canonicalUrl: parsed.canonicalUrl,
    mode: "timeline",
    query: { kind: "profile", screenName: parsed.screenName, canonicalUrl: parsed.canonicalUrl },
    focalIndex: 0,
    tweets
  };
}

function providerRoot(value) {
  return String(value || "https://api.fxtwitter.com/2")
    .replace(/\/+$/, "")
    .replace(/\/status$/i, "");
}

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.trunc(number)));
}

export class FxTwitterProvider {
  constructor({
    fetchImpl = globalThis.fetch,
    baseUrl = process.env.TWEET_PROVIDER_URL || "https://api.fxtwitter.com/2",
    timeoutMs = Number(process.env.TWEET_PROVIDER_TIMEOUT_MS || 15000),
    timelineCount = Number(process.env.TWEET_TIMELINE_COUNT || 12),
    replyCount = Number(process.env.TWEET_REPLY_COUNT || 20)
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.baseUrl = providerRoot(baseUrl);
    this.timeoutMs = boundedInteger(timeoutMs, 15000, 1000, 60000);
    this.timelineCount = boundedInteger(timelineCount, 12, 1, 20);
    this.replyCount = boundedInteger(replyCount, 20, 0, 30);
  }

  async #request(pathname, { signal } = {}) {
    const scope = requestScope({ signal, timeoutMs: this.timeoutMs, timeoutMessage: "公开推文数据源响应超时" });
    let response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${pathname}`, {
        headers: {
          accept: "application/json",
          "user-agent": "TweetToaster/2.0 (+https://github.com/cn-matsuri/TweetToaster)"
        },
        signal: scope.signal
      });
      scope.signal.throwIfAborted();
      if (response.status === 204) return { code: 204, results: [] };
      const bytes = await readLimitedBody(response, 4 * 1024 * 1024, { signal: scope.signal });
      let payload;
      try {
        payload = JSON.parse(bytes.toString("utf8"));
      } catch {
        throw new TweetProviderError("公开推文数据源返回了无效响应", { status: 502 });
      }
      if (!response.ok && payload?.code !== 200) {
        throw new TweetProviderError(payload?.message || `公开推文数据源错误 (${response.status})`, {
          status: response.status === 404 ? 404 : 502
        });
      }
      return payload;
    } catch (error) {
      const timedOut = scope.signal.aborted;
      scope.abort(error);
      // A cancelled job must not be mistaken for a provider failure and retried.
      signal?.throwIfAborted();
      if (error instanceof TweetProviderError) throw error;
      const message = timedOut ? "公开推文数据源响应超时"
        : error?.code === "REMOTE_BODY_TOO_LARGE" ? "公开推文数据源返回的内容过大"
          : "无法连接公开推文数据源";
      throw new TweetProviderError(message, { status: 503, code: "PROVIDER_UNAVAILABLE" });
    } finally {
      await cancelResponseBody(response);
      scope.dispose();
    }
  }

  async fetchTweet(input, { signal } = {}) {
    signal?.throwIfAborted();
    const parsed = parseTweetInput(input);
    if (parsed.kind === "profile") {
      return this.#fetchTimeline(parsed, { signal });
    }

    try {
      const payload = await this.#request(`/conversation/${parsed.id}?ranking_mode=likes`, { signal });
      return normalizeConversationResponse(payload, parsed, { maxReplies: this.replyCount });
    } catch (conversationError) {
      signal?.throwIfAborted();
      try {
        const payload = await this.#request(`/status/${parsed.id}`, { signal });
        return normalizeProviderResponse(payload, parsed);
      } catch (statusError) {
        signal?.throwIfAborted();
        statusError.cause = conversationError;
        throw statusError;
      }
    }
  }

  async #fetchTimeline(parsed, { signal } = {}) {
    // FxEmbed's username timeline path resolves a handle before fetching posts.
    // A transient resolution failure can return 404 even for an existing user.
    // Resolve the public profile and use the documented id:<id> route once;
    // all three requests share one deadline, rather than multiplying timeouts.
    const scope = requestScope({ signal, timeoutMs: this.timeoutMs, timeoutMessage: "公开推文数据源响应超时" });
    const options = { signal: scope.signal };
    const handle = encodeURIComponent(parsed.screenName);
    const query = new URLSearchParams({ count: String(this.timelineCount) });
    let recovering = false;
    try {
      let payload;
      try {
        payload = await this.#request(`/profile/${handle}/statuses?${query}`, options);
      } catch (error) {
        scope.signal.throwIfAborted();
        if (error.status !== 404) throw error;
      }
      if (payload && payload.code !== 404) {
        return normalizeTimelineResponse(payload, parsed, { maxStatuses: this.timelineCount });
      }
      recovering = true;
      scope.signal.throwIfAborted();
      const profile = await this.#request(`/profile/${handle}`, options);
      const id = profile?.user?.id;
      const screenName = profile?.user?.screen_name;
      if (profile?.code !== 200 || typeof id !== "string" || !/^\d{1,20}$/.test(id) ||
          typeof screenName !== "string" || screenName.toLowerCase() !== parsed.screenName.toLowerCase()) {
        throw new TweetProviderError("无法确认主页身份", { status: 503 });
      }
      scope.signal.throwIfAborted();
      const recovered = await this.#request(`/profile/id:${id}/statuses?${query}`, options);
      // HTTP 200 can still carry an upstream error code. Only a successful
      // timeline may produce the actionable "no authored posts" result below.
      if (recovered?.code !== 200) throw new TweetProviderError("公开推文数据源未返回有效主页数据");
      return normalizeTimelineResponse(recovered, parsed, { maxStatuses: this.timelineCount });
    } catch (error) {
      signal?.throwIfAborted();
      if (scope.signal.aborted) {
        throw new TweetProviderError("公开推文数据源响应超时", { status: 503, code: "PROVIDER_UNAVAILABLE" });
      }
      if (!recovering || error.code === "TIMELINE_NOT_FOUND") throw error;
      const unavailable = new TweetProviderError("暂时无法读取该主页，请稍后重试或粘贴具体推文链接", {
        status: 503, code: "TIMELINE_UNAVAILABLE"
      });
      unavailable.cause = error;
      throw unavailable;
    } finally {
      scope.dispose();
    }
  }
}

function deepFreeze(value) {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/**
 * Keeps a public instance from hammering the free upstream API. Identical
 * queries arriving together share one request, a short-lived cache answers
 * repeats, and total upstream concurrency is capped. Results are frozen: a
 * cache hit returns the very same object, which callers can rely on to
 * recognise data they have already seen.
 */
export class CachedTweetProvider {
  #entries = new Map();
  #flights = new SharedFlights();

  constructor(provider, {
    ttlMs = 30_000, maxEntries = 500, maxConcurrent = 8, maxQueue = 64, now = () => performance.now()
  } = {}) {
    if (typeof provider?.fetchTweet !== "function") throw new TypeError("provider must implement fetchTweet");
    this.provider = provider;
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
    this.now = now;
    this.gate = new Semaphore(maxConcurrent, {
      maxQueue,
      busy: () => new TweetProviderError("当前查询人数较多，请稍后重试", { status: 503, code: "PROVIDER_BUSY" })
    });
  }

  get size() { return this.#entries.size; }

  async fetchTweet(input, { signal } = {}) {
    signal?.throwIfAborted();
    const key = tweetQueryKey(input); // Rejects invalid input before it can occupy a slot.
    const cached = this.#entries.get(key);
    if (cached) {
      if (cached.expiresAt > this.now()) return cached.data;
      this.#entries.delete(key);
    }
    return this.#flights.run(key, async (shared) => {
      const data = deepFreeze(await this.gate.run(() => this.provider.fetchTweet(input, { signal: shared }), { signal: shared }));
      if (this.ttlMs > 0 && this.maxEntries > 0) {
        while (this.#entries.size >= this.maxEntries) this.#entries.delete(this.#entries.keys().next().value);
        this.#entries.set(key, { data, expiresAt: this.now() + this.ttlMs });
      }
      return data;
    }, { signal });
  }

  clear() {
    this.#entries.clear();
  }
}

export function isPrivateHostname(hostname) {
  const name = hostname.toLowerCase();
  if (name === "localhost" || name.endsWith(".local")) return true;
  const mapped = name.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return PRIVATE_ADDRESSES.check(mapped[1], "ipv4");
  const family = isIP(name);
  if (!family) return false;
  return PRIVATE_ADDRESSES.check(name, family === 4 ? "ipv4" : "ipv6");
}
