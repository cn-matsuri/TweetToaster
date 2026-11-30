import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import {
  ByteBudget, clientAddress, clientKey, ClientLimits, isLocalAddress, normalizeAddress,
  parseAddressList, RateLimiter, Semaphore, SharedFlights
} from "../src/limits.mjs";

const request = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test("addresses are normalized before they are trusted or counted", () => {
  assert.equal(normalizeAddress("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(normalizeAddress(" 203.0.113.7:51234 "), "203.0.113.7");
  assert.equal(normalizeAddress("[2001:DB8::1]"), "2001:db8::1");
  assert.equal(normalizeAddress("fe80::1%eth0"), "fe80::1");
  for (const value of ["", "unknown", "example.com", "1.2.3", null, 7]) assert.equal(normalizeAddress(value), "");
  for (const local of ["127.0.0.1", "10.2.3.4", "172.17.0.1", "192.168.1.1", "100.64.0.1", "::1", "fd00::2", "fe80::1"]) {
    assert.equal(isLocalAddress(local), true, local);
  }
  for (const remote of ["203.0.113.7", "8.8.8.8", "2001:db8::1"]) assert.equal(isLocalAddress(remote), false, remote);
});

test("forwarding headers are believed only from a local proxy", () => {
  const spoofed = { "x-forwarded-for": "198.51.100.1", "cf-connecting-ip": "198.51.100.2", "x-real-ip": "198.51.100.3" };
  assert.equal(clientAddress(request("203.0.113.7", spoofed)), "203.0.113.7", "a direct client cannot name itself");
  assert.equal(clientAddress(request("172.17.0.1", spoofed)), "198.51.100.2", "Cloudflare's header wins behind a local proxy");
  assert.equal(clientAddress(request("127.0.0.1", { "x-real-ip": "198.51.100.3" })), "198.51.100.3");
  // The client wrote the first entry; the proxy we trust appended the last public one.
  assert.equal(clientAddress(request("::ffff:127.0.0.1", { "x-forwarded-for": "1.1.1.1, 198.51.100.9, 10.0.0.5" })), "198.51.100.9");
  assert.equal(clientAddress(request("127.0.0.1", { "x-forwarded-for": "garbage, 10.0.0.5" })), "127.0.0.1");
  assert.equal(clientAddress(request("127.0.0.1", spoofed), { trustProxy: false }), "127.0.0.1");
  assert.equal(clientAddress(request("203.0.113.7", { "x-forwarded-for": "198.51.100.1" }), { trustProxy: true }), "198.51.100.1");
});

test("one IPv6 subscriber is one client; allowlists accept addresses and ranges", () => {
  assert.equal(clientKey("203.0.113.7"), "203.0.113.7");
  assert.equal(clientKey("2001:db8:1:2:aaaa:bbbb:cccc:dddd"), clientKey("2001:db8:1:2::1"));
  assert.notEqual(clientKey("2001:db8:1:2::1"), clientKey("2001:db8:1:3::1"));
  assert.equal(clientKey("2001:db8::1"), "2001:db8:0:0::/64");
  const list = parseAddressList(" 203.0.113.7, 198.51.100.0/24 ,2001:db8::/32 ");
  assert.equal(list.check("203.0.113.7", "ipv4"), true);
  assert.equal(list.check("198.51.100.200", "ipv4"), true);
  assert.equal(list.check("2001:db8:5::1", "ipv6"), true);
  assert.equal(list.check("203.0.113.8", "ipv4"), false);
  assert.equal(parseAddressList(undefined).check("203.0.113.7", "ipv4"), false);
  for (const invalid of ["example.com", "1.2.3.4/40", "::1/200", "1.2.3.4/x"]) {
    assert.throws(() => parseAddressList(invalid), TypeError, invalid);
  }
});

test("rate limiter allows a burst, refills evenly and stays bounded", () => {
  let now = 0;
  const limiter = new RateLimiter({ maxKeys: 8, now: () => now });
  for (let index = 0; index < 3; index += 1) assert.equal(limiter.take("a", 3, 60_000), 0);
  assert.equal(limiter.take("a", 3, 60_000), 20_000, "the caller learns when to come back");
  assert.equal(limiter.take("b", 3, 60_000), 0, "clients are independent");
  now = 19_999;
  assert.ok(limiter.take("a", 3, 60_000) > 0);
  now = 20_000;
  assert.equal(limiter.take("a", 3, 60_000), 0);
  assert.equal(limiter.take("unlimited", 0), 0);
  for (let index = 0; index < 100; index += 1) limiter.take(`flood-${index}`, 3, 60_000);
  assert.ok(limiter.size <= 8, "a flood of new keys cannot grow memory without bound");
  now += 120_000;
  limiter.prune();
  assert.equal(limiter.size, 0, "refilled buckets are forgotten");
  assert.throws(() => new RateLimiter({ maxKeys: 0 }), RangeError);
});

test("semaphore caps concurrency, queues in order, refuses overflow and forgets cancelled waiters", async () => {
  const gate = new Semaphore(1, { maxQueue: 1 });
  const order = [];
  let releaseFirst;
  const first = gate.run(() => {
    order.push("first");
    return new Promise((resolve) => { releaseFirst = resolve; });
  });
  const second = gate.run(async () => { order.push("second"); });
  assert.deepEqual(order, ["first"], "the second task has not started while the only slot is taken");
  await assert.rejects(gate.run(async () => "third"), { status: 503, code: "SERVER_BUSY" });
  assert.equal(gate.active, 1);
  assert.equal(gate.waiting, 1);
  releaseFirst();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(gate.active, 0);

  let releaseHolder;
  const holder = gate.run(() => new Promise((resolve) => { releaseHolder = resolve; }));
  const controller = new AbortController();
  let started = false;
  const reason = new Error("caller left");
  const waiting = assert.rejects(gate.run(async () => { started = true; }, { signal: controller.signal }), (error) => error === reason);
  controller.abort(reason);
  await waiting;
  assert.equal(gate.waiting, 0, "an abandoned waiter frees its place in line");
  releaseHolder();
  await holder;
  assert.equal(started, false);
  assert.equal(await gate.run(async () => "free again"), "free again");
  await assert.rejects(gate.run(async () => { throw new Error("task failed"); }), /task failed/);
  assert.equal(gate.active, 0, "a failing task still returns its slot");
  assert.throws(() => new Semaphore(0), RangeError);
});

test("shared flights run identical work once and cancel it only when every caller has left", async () => {
  const flights = new SharedFlights();
  let runs = 0;
  let finish;
  let workSignal;
  const work = (signal) => {
    runs += 1;
    workSignal = signal;
    return new Promise((resolve, reject) => {
      finish = resolve;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const leaving = new AbortController();
  const staying = new AbortController();
  const gone = new Error("first caller left");
  const first = assert.rejects(flights.run("key", work, { signal: leaving.signal }), (error) => error === gone);
  const second = flights.run("key", work, { signal: staying.signal });
  const third = flights.run("key", work);
  await turn();
  assert.equal(runs, 1);
  leaving.abort(gone);
  await first;
  assert.equal(workSignal.aborted, false, "others are still waiting for the result");
  finish("shared result");
  assert.equal(await second, "shared result");
  assert.equal(await third, "shared result");
  assert.equal(flights.size, 0);

  // The last caller's cancellation stops the work, waits for it to settle,
  // and is never inherited by a caller arriving afterwards.
  const only = new AbortController();
  const reason = new Error("nobody wants this any more");
  let settled = false;
  let releaseCleanup;
  const slow = (signal) => new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => { releaseCleanup = () => reject(signal.reason); }, { once: true });
  });
  const cancelled = assert.rejects(flights.run("slow", slow, { signal: only.signal }), (error) => error === reason)
    .finally(() => { settled = true; });
  await turn();
  only.abort(reason);
  await turn();
  assert.equal(settled, false, "capacity is not returned before the work has stopped");
  assert.equal(await flights.run("slow", async () => "fresh"), "fresh");
  releaseCleanup();
  await cancelled;

  await assert.rejects(flights.run("pre", async () => "never", { signal: AbortSignal.abort(reason) }), (error) => error === reason);
  await assert.rejects(flights.run("failing", async () => { throw new Error("upstream failed"); }), /upstream failed/);
  assert.equal(await flights.run("failing", async () => "recovered"), "recovered", "failures are not remembered");
});

test("byte budget admits within its limit and releases exactly once", () => {
  const budget = new ByteBudget(100);
  const first = budget.lease();
  assert.equal(first.add(60), true);
  const second = budget.lease();
  assert.equal(second.add(41), false, "a refused chunk reserves nothing");
  assert.equal(second.add(40), true);
  assert.equal(budget.used, 100);
  first.release();
  first.release();
  assert.equal(budget.used, 40);
  second.release();
  assert.equal(budget.used, 0);
  assert.throws(() => new ByteBudget(0), RangeError);
});

test("client limits throttle public clients and never local or allowlisted ones", (t) => {
  const warnings = [];
  const limits = new ClientLimits({
    limits: { render: 2, query: 0 },
    allow: parseAddressList("198.51.100.50"),
    log: (line) => warnings.push(line)
  });
  t.after(() => limits.close());
  const visitor = limits.identify(request("172.17.0.1", { "cf-connecting-ip": "203.0.113.7" }));
  assert.equal(visitor, "203.0.113.7");
  limits.consume("render", visitor);
  limits.consume("render", visitor);
  assert.throws(() => limits.consume("render", visitor), (error) => {
    assert.equal(error.status, 429);
    assert.equal(error.code, "RATE_LIMITED");
    assert.ok(error.retryAfter >= 1);
    return true;
  });
  limits.consume("query", visitor); // A limit of 0 means unlimited.
  limits.consume("render", limits.identify(request("172.17.0.1", { "cf-connecting-ip": "203.0.113.8" })));

  assert.equal(limits.identify(request("127.0.0.1")), null, "a Bot on the same host is never throttled");
  assert.equal(limits.identify(request("172.17.0.1", { "x-forwarded-for": "198.51.100.50" })), null);
  for (let index = 0; index < 10; index += 1) limits.consume("render", null);
  // Operators learn once, in the log, how visitors are being told apart.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /per-client limits are active.*cf-connecting-ip/);
  assert.doesNotMatch(warnings.join("\n"), /203\.0\.113/, "visitor addresses are not written to the log");
  // A proxy that hides its clients would otherwise make everyone share one bucket.
  assert.equal(limits.identify(request("172.17.0.1", { "x-forwarded-proto": "https" })), null);
  limits.identify(request("172.17.0.1", { "x-forwarded-proto": "https" }));
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /not forwarding the client address/);
  // A proxy on another machine is not believed by default; say how to change that.
  assert.equal(limits.identify(request("203.0.113.200", { "x-forwarded-for": "198.51.100.77" })), "203.0.113.200");
  limits.identify(request("203.0.113.200", { "x-forwarded-for": "198.51.100.78" }));
  assert.equal(warnings.length, 3);
  assert.match(warnings[2], /TRUST_PROXY=true/);
});
