import { BlockList, isIP } from "node:net";
import { performance } from "node:perf_hooks";

// Capacity and fairness primitives for a single public process. Everything is
// bounded in memory and none of it needs an external store.

const LOCAL_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.168.0.0", 16]
]) LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv4");
for (const [network, prefix] of [["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10]]) {
  LOCAL_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

function limitError(message, code, status, extra) {
  return Object.assign(new Error(message), { status, code }, extra);
}

/** Returns a bare IPv4/IPv6 literal, or "" when the value is not an address. */
export function normalizeAddress(value) {
  if (typeof value !== "string") return "";
  let address = value.trim().toLowerCase();
  if (address.startsWith("[")) address = address.slice(1, address.indexOf("]") === -1 ? undefined : address.indexOf("]"));
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(address)) address = address.slice(0, address.lastIndexOf(":"));
  const zone = address.indexOf("%");
  if (zone !== -1) address = address.slice(0, zone);
  const mapped = address.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) address = mapped[1];
  return isIP(address) ? address : "";
}

export function isLocalAddress(address) {
  const family = isIP(address);
  if (!family) return false;
  return LOCAL_ADDRESSES.check(address, family === 4 ? "ipv4" : "ipv6");
}

/**
 * The address a request is accounted to. Forwarding headers are spoofable, so
 * by default ("auto") they are honoured only when the TCP peer is a local
 * reverse proxy: loopback, a private network, or the Docker bridge.
 */
export function clientAddress(request, options) {
  return resolveClient(request, options).address;
}

/** As clientAddress, also naming where the address came from ("peer" or a header). */
export function resolveClient(request, { trustProxy = "auto" } = {}) {
  const peer = normalizeAddress(request.socket?.remoteAddress || "");
  if (trustProxy === false || (trustProxy !== true && !isLocalAddress(peer))) return { address: peer, source: "peer" };
  const headers = request.headers || {};
  for (const name of ["cf-connecting-ip", "x-real-ip"]) {
    const address = normalizeAddress(Array.isArray(headers[name]) ? headers[name][0] : headers[name]);
    if (address) return { address, source: name };
  }
  // Each proxy appends the peer it saw, so the right-most public entry is the
  // one written by the nearest proxy we trust; anything before it is client input.
  const forwarded = String(headers["x-forwarded-for"] || "").split(",");
  for (let index = forwarded.length - 1; index >= 0; index -= 1) {
    const address = normalizeAddress(forwarded[index]);
    if (address && !isLocalAddress(address)) return { address, source: "x-forwarded-for" };
  }
  return { address: peer, source: "peer" };
}

/** One key per IPv4 address or IPv6 /64, which is what a single subscriber gets. */
export function clientKey(address) {
  if (isIP(address) !== 6) return address;
  const [head, tail = ""] = address.split("::");
  const leading = head ? head.split(":") : [];
  const trailing = tail ? tail.split(":") : [];
  const groups = address.includes("::")
    ? [...leading, ...Array(Math.max(0, 8 - leading.length - trailing.length)).fill("0"), ...trailing]
    : leading;
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/** Parses "1.2.3.4, 2001:db8::/32" into a BlockList; invalid entries are reported, not ignored. */
export function parseAddressList(value) {
  const list = new BlockList();
  for (const entry of String(value || "").split(",").map((item) => item.trim()).filter(Boolean)) {
    const [address, prefix] = entry.split("/");
    const family = isIP(address);
    const bits = prefix === undefined ? null : Number(prefix);
    if (!family || (bits !== null && (!Number.isInteger(bits) || bits < 0 || bits > (family === 4 ? 32 : 128)))) {
      throw new TypeError(`Invalid address or CIDR range: ${entry}`);
    }
    if (bits === null) list.addAddress(address, family === 4 ? "ipv4" : "ipv6");
    else list.addSubnet(address, bits, family === 4 ? "ipv4" : "ipv6");
  }
  return list;
}

/** Token buckets: `limit` requests may burst, then refill evenly over `windowMs`. */
export class RateLimiter {
  #buckets = new Map();

  constructor({ maxKeys = 50_000, now = () => performance.now() } = {}) {
    if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) throw new RangeError("maxKeys must be a positive integer");
    this.maxKeys = maxKeys;
    this.now = now;
  }

  get size() { return this.#buckets.size; }

  /** Returns 0 when the request may proceed, otherwise the milliseconds until it may. */
  take(key, limit, windowMs = 60_000) {
    if (!(limit > 0)) return 0;
    const now = this.now();
    const rate = limit / windowMs;
    let bucket = this.#buckets.get(key);
    if (!bucket) {
      if (this.#buckets.size >= this.maxKeys) this.#evict(now);
      bucket = { tokens: limit, at: now, fullAt: now };
      this.#buckets.set(key, bucket);
    }
    bucket.tokens = Math.min(limit, bucket.tokens + (now - bucket.at) * rate);
    bucket.at = now;
    if (bucket.tokens < 1) return Math.max(1, Math.ceil((1 - bucket.tokens) / rate));
    bucket.tokens -= 1;
    bucket.fullAt = now + (limit - bucket.tokens) / rate;
    return 0;
  }

  /** Drops buckets that have refilled; they carry no information any more. */
  prune(now = this.now()) {
    for (const [key, bucket] of this.#buckets) {
      if (bucket.fullAt <= now) this.#buckets.delete(key);
    }
  }

  #evict(now) {
    this.prune(now);
    // Under a flood of distinct keys, forget the oldest quarter rather than grow.
    let excess = this.#buckets.size - Math.floor(this.maxKeys * 0.75);
    for (const key of this.#buckets.keys()) {
      if (excess-- <= 0) break;
      this.#buckets.delete(key);
    }
  }
}

/** Bounded concurrency with a bounded, cancellable waiting line. */
export class Semaphore {
  #active = 0;
  #waiting = [];

  constructor(max, { maxQueue = 0, busy = () => limitError("服务器繁忙，请稍后重试", "SERVER_BUSY", 503) } = {}) {
    if (!Number.isSafeInteger(max) || max < 1) throw new RangeError("max must be a positive integer");
    if (!Number.isSafeInteger(maxQueue) || maxQueue < 0) throw new RangeError("maxQueue must be a non-negative integer");
    this.max = max;
    this.maxQueue = maxQueue;
    this.busy = busy;
  }

  get active() { return this.#active; }
  get waiting() { return this.#waiting.length; }

  async run(task, { signal } = {}) {
    signal?.throwIfAborted();
    if (this.#active < this.max) this.#active += 1;
    else {
      if (this.#waiting.length >= this.maxQueue) throw this.busy();
      await new Promise((resolve, reject) => {
        const waiter = { resolve, reject, signal, abort: null };
        waiter.abort = () => {
          const index = this.#waiting.indexOf(waiter);
          if (index !== -1) this.#waiting.splice(index, 1);
          reject(signal.reason);
        };
        signal?.addEventListener("abort", waiter.abort, { once: true });
        this.#waiting.push(waiter);
      });
    }
    try {
      return await task();
    } finally {
      const next = this.#waiting.shift();
      // Hand the slot over directly so a burst cannot overtake the waiting line.
      if (next) {
        next.signal?.removeEventListener("abort", next.abort);
        next.resolve();
      } else this.#active -= 1;
    }
  }
}

/**
 * Shares one in-flight operation between identical concurrent requests. The
 * work is cancelled only when every caller has gone, and that last caller does
 * not settle until the work has really stopped.
 */
export class SharedFlights {
  #flights = new Map();

  get size() { return this.#flights.size; }

  async run(key, work, { signal } = {}) {
    signal?.throwIfAborted();
    let flight = this.#flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      flight = { controller, waiters: 0, promise: null };
      flight.promise = Promise.resolve()
        .then(() => work(controller.signal))
        .finally(() => { if (this.#flights.get(key) === flight) this.#flights.delete(key); });
      flight.promise.catch(() => {});
      this.#flights.set(key, flight);
    }
    flight.waiters += 1;
    if (!signal) {
      try { return await flight.promise; } finally { flight.waiters -= 1; }
    }
    let abort;
    const aborted = new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    aborted.catch(() => {});
    try {
      return await Promise.race([flight.promise, aborted]);
    } catch (error) {
      if (!signal.aborted) throw error;
      if (flight.waiters === 1) {
        // Nobody else wants the result. Later callers must start afresh
        // instead of inheriting this caller's cancellation.
        if (this.#flights.get(key) === flight) this.#flights.delete(key);
        flight.controller.abort(signal.reason);
        await flight.promise.catch(() => {});
      }
      throw signal.reason;
    } finally {
      flight.waiters -= 1;
      signal.removeEventListener("abort", abort);
    }
  }
}

/** Admission control for request bodies that stay in memory until their job ends. */
export class ByteBudget {
  #used = 0;

  constructor(maxBytes) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive integer");
    this.maxBytes = maxBytes;
  }

  get used() { return this.#used; }

  lease() {
    let held = 0;
    return {
      add: (bytes) => {
        if (this.#used + bytes > this.maxBytes) return false;
        this.#used += bytes;
        held += bytes;
        return true;
      },
      release: () => {
        this.#used -= held;
        held = 0;
      }
    };
  }
}

/**
 * Per-client limits for the expensive routes. Local callers (a Bot on the same
 * host, the renderer's own Chromium, a proxy that hides the client address)
 * are never rate limited: throttling them would throttle everyone at once.
 */
export class ClientLimits {
  #notes = new Set();

  constructor({
    limits = {}, windowMs = 60_000, trustProxy = "auto", allow = new BlockList(),
    limiter = new RateLimiter(), log = console.warn
  } = {}) {
    this.limits = limits;
    this.windowMs = windowMs;
    this.trustProxy = trustProxy;
    this.allow = allow;
    this.limiter = limiter;
    this.log = log;
    this.timer = setInterval(() => this.limiter.prune(), windowMs);
    this.timer.unref?.();
  }

  // Each deployment mistake is worth one log line, never one per request.
  #note(key, line) {
    if (this.#notes.has(key)) return;
    this.#notes.add(key);
    this.log(`TweetToaster: ${line}`);
  }

  /** The accounting key for a request, or null when the caller is exempt. */
  identify(request) {
    const { address, source } = resolveClient(request, { trustProxy: this.trustProxy });
    if (!address) return null;
    const headers = request.headers || {};
    const forwarded = headers["cf-connecting-ip"] || headers["x-real-ip"] || headers["x-forwarded-for"];
    if (isLocalAddress(address)) {
      if (!forwarded && (headers.via || headers["x-forwarded-proto"] || headers["cf-ray"])) {
        this.#note("hidden", "a reverse proxy is not forwarding the client address (X-Forwarded-For); per-client limits are disabled for its traffic.");
      }
      return null;
    }
    if (source === "peer" && forwarded && this.trustProxy === "auto") {
      // Either a direct client inventing headers (correctly ignored), or a
      // proxy on another machine, whose visitors would all share one limit.
      this.#note("ignored", "forwarding headers from a non-local peer were ignored. If that peer is your own reverse proxy, set TRUST_PROXY=true.");
    } else {
      this.#note("active", `per-client limits are active; client addresses are taken from ${source === "peer" ? "the connection" : source}.`);
    }
    if (this.allow.check(address, isIP(address) === 4 ? "ipv4" : "ipv6")) return null;
    return clientKey(address);
  }

  /** Throws a 429 with a Retry-After hint when `client` has exhausted `name`. */
  consume(name, client) {
    if (!client) return;
    const waitMs = this.limiter.take(`${name}:${client}`, this.limits[name], this.windowMs);
    if (!waitMs) return;
    throw limitError("请求过于频繁，请稍后再试", "RATE_LIMITED", 429, { retryAfter: Math.ceil(waitMs / 1000) });
  }

  close() {
    clearInterval(this.timer);
  }
}
