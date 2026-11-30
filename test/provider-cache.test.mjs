import assert from "node:assert/strict";
import { setImmediate as turn } from "node:timers/promises";
import test from "node:test";
import { CachedTweetProvider, parseTweetInput, tweetQueryKey, TweetProviderError } from "../src/provider.mjs";
import { normalizedTweet } from "./fixtures.mjs";

function upstream() {
  const state = { calls: [], pending: [] };
  state.provider = {
    fetchTweet: (input, { signal } = {}) => {
      state.calls.push(input);
      return new Promise((resolve, reject) => {
        state.pending.push({ resolve: () => resolve(normalizedTweet()), reject });
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
  };
  state.answer = () => state.pending.shift().resolve();
  return state;
}

test("links survive being pasted inside a sentence, on mirrors, or without an author", () => {
  for (const [input, id] of [
    ["看看这条 https://x.com/minatoaqua/status/1383771374183878658?s=20 很有趣", "1383771374183878658"],
    ["推荐https://twitter.com/minatoaqua/status/1383771374183878658，快看", "1383771374183878658"],
    ["Check this out: x.com/minatoaqua/status/1383771374183878658.", "1383771374183878658"],
    ["https://vxtwitter.com/minatoaqua/status/1383771374183878658", "1383771374183878658"],
    ["https://fixvx.com/minatoaqua/status/1383771374183878658/photo/1", "1383771374183878658"],
    ["https://m.twitter.com/minatoaqua/status/1383771374183878658", "1383771374183878658"],
    ["https://x.com/i/web/status/1383771374183878658", "1383771374183878658"],
    ["https://x.com/i/status/1383771374183878658", "1383771374183878658"]
  ]) {
    const parsed = parseTweetInput(input);
    assert.equal(parsed.kind, "status", input);
    assert.equal(parsed.id, id, input);
    assert.doesNotMatch(parsed.canonicalUrl, /i\/web/, "the canonical address is one X itself serves");
  }
  assert.equal(parseTweetInput("主页在 https://x.com/suisei_hosimati 这里").screenName, "suisei_hosimati");
  // A look-alike host, or another site's path that merely contains ours, is not a link to X.
  for (const input of [
    "https://notx.com/user/status/123", "https://x.com.evil.example/user/status/123",
    "https://evil.example/x.com/user/status/123", "see evil.example/twitter.com/user/status/123 now",
    "https://x.com/user/status/123456789012345678901", "x".repeat(2049), "两个 单词"
  ]) {
    assert.throws(() => parseTweetInput(input), TweetProviderError, input);
  }
  assert.equal(tweetQueryKey("@Suisei_Hosimati"), tweetQueryKey("https://twitter.com/suisei_hosimati/media"));
  assert.equal(tweetQueryKey("x.com/a/status/42"), tweetQueryKey("https://fxtwitter.com/b/status/42?s=1"));
  assert.notEqual(tweetQueryKey("x.com/a/status/42"), tweetQueryKey("x.com/a/status/43"));
});

test("identical concurrent queries share one upstream request and repeats come from a short cache", async () => {
  let now = 0;
  const source = upstream();
  const provider = new CachedTweetProvider(source.provider, { ttlMs: 1000, now: () => now });
  const requests = ["@minatoaqua", "https://x.com/MinatoAqua", "twitter.com/minatoaqua/media"].map((input) => provider.fetchTweet(input));
  await turn();
  assert.equal(source.calls.length, 1);
  source.answer();
  const [first, second, third] = await Promise.all(requests);
  assert.equal(first, second);
  assert.equal(second, third);
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.tweets[0].author), "shared results cannot be mutated by one caller");
  assert.equal(await provider.fetchTweet("minatoaqua"), first, "a cache hit is the very same object");
  assert.equal(source.calls.length, 1);
  now = 1000;
  const refreshed = provider.fetchTweet("minatoaqua");
  await turn();
  source.answer();
  assert.notEqual(await refreshed, first, "the cache expires");
  assert.equal(source.calls.length, 2);
  const other = provider.fetchTweet("https://x.com/minatoaqua/status/1383771374183878658");
  await turn();
  source.answer();
  await other;
  assert.equal(source.calls.length, 3, "a post and its author's profile are different queries");
  provider.clear();
  assert.equal(provider.size, 0);
});

test("invalid input and failures are never cached, and failures reach every waiting caller", async () => {
  const source = upstream();
  const provider = new CachedTweetProvider(source.provider);
  await assert.rejects(provider.fetchTweet("not a handle"), { code: "INVALID_INPUT" });
  assert.equal(source.calls.length, 0, "invalid input never occupies an upstream slot");
  const failure = new TweetProviderError("upstream down", { status: 503, code: "PROVIDER_UNAVAILABLE" });
  const waiting = [provider.fetchTweet("minatoaqua"), provider.fetchTweet("minatoaqua")];
  const rejected = Promise.all(waiting.map((request) => assert.rejects(request, (error) => error === failure)));
  await turn();
  source.pending.shift().reject(failure);
  await rejected;
  const retry = provider.fetchTweet("minatoaqua");
  await turn();
  assert.equal(source.calls.length, 2, "the next query tries the upstream again");
  source.answer();
  assert.equal((await retry).id, "1383771374183878658");
});

test("a caller's cancellation stops the upstream only when nobody else is waiting", async () => {
  const source = upstream();
  const provider = new CachedTweetProvider(source.provider);
  const leaving = new AbortController();
  const reason = new Error("client disconnected");
  const left = assert.rejects(provider.fetchTweet("minatoaqua", { signal: leaving.signal }), (error) => error === reason);
  const staying = provider.fetchTweet("minatoaqua");
  await turn();
  leaving.abort(reason);
  await left;
  source.answer();
  assert.equal((await staying).id, "1383771374183878658");

  const alone = new AbortController();
  const cancelled = assert.rejects(provider.fetchTweet("suisei_hosimati", { signal: alone.signal }), (error) => error === reason);
  await turn();
  alone.abort(reason);
  await cancelled;
  assert.equal(source.calls.length, 2);
  const again = provider.fetchTweet("suisei_hosimati");
  await turn();
  assert.equal(source.calls.length, 3, "a cancelled request is not handed to the next caller");
  source.pending.at(-1).resolve();
  await again;
  await assert.rejects(provider.fetchTweet("minatoaqua", { signal: AbortSignal.abort(reason) }), (error) => error === reason);
});

test("upstream concurrency is capped and an overlong queue is refused clearly", async () => {
  const source = upstream();
  const provider = new CachedTweetProvider(source.provider, { maxConcurrent: 2, maxQueue: 1 });
  const running = ["user_a", "user_b", "user_c"].map((handle) => provider.fetchTweet(handle));
  await turn();
  assert.equal(source.calls.length, 2, "the third query waits its turn");
  await assert.rejects(provider.fetchTweet("user_d"), { status: 503, code: "PROVIDER_BUSY" });
  source.answer();
  await running[0];
  await turn();
  assert.equal(source.calls.length, 3);
  source.answer();
  source.answer();
  await Promise.all(running);
  assert.throws(() => new CachedTweetProvider({}), TypeError);
});
