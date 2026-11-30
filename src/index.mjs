import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTweetToasterServer } from "./app.mjs";
import { MemoryJobQueue } from "./jobs.mjs";
import { ByteBudget, ClientLimits, parseAddressList } from "./limits.mjs";
import { CachedTweetProvider, FxTwitterProvider } from "./provider.mjs";
import { MediaProxy } from "./remote.mjs";
import { BotRenderer } from "./renderer.mjs";
import { MemorySnapshotStore } from "./snapshots.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(projectRoot, "Matsuri_translation/frontend");
const cacheDir = path.join(publicDir, "cache");
const host = process.env.HOST || "0.0.0.0";
const port = Number(process.env.PORT || 8082);

// A typo in an operator setting must not silently disable a protection.
function setting(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a number between ${min} and ${max}, got "${raw}"`);
  }
  return Math.trunc(value);
}

function trustProxySetting() {
  const raw = (process.env.TRUST_PROXY || "auto").trim().toLowerCase();
  if (["auto", ""].includes(raw)) return "auto";
  if (["1", "true", "yes", "on"].includes(raw)) return true;
  if (["0", "false", "no", "off"].includes(raw)) return false;
  throw new RangeError(`TRUST_PROXY must be auto, true or false, got "${process.env.TRUST_PROXY}"`);
}

const megabyte = 1024 * 1024;
const provider = new CachedTweetProvider(new FxTwitterProvider(), {
  ttlMs: setting("TWEET_CACHE_SECONDS", 30, { max: 3600 }) * 1000,
  maxConcurrent: setting("TWEET_PROVIDER_CONCURRENCY", 8, { min: 1, max: 64 })
});
const jobs = new MemoryJobQueue({
  maxPerOwner: setting("MAX_JOBS_PER_CLIENT", 3, { max: 50 })
});
const snapshots = new MemorySnapshotStore({
  maxEntries: setting("SNAPSHOT_MAX_ENTRIES", 2000, { min: 1, max: 100_000 }),
  maxBytes: setting("SNAPSHOT_MAX_MB", 64, { min: 1, max: 1024 }) * megabyte,
  ttlMs: setting("SNAPSHOT_TTL_MINUTES", 180, { min: 1, max: 24 * 60 }) * 60 * 1000
});
const limits = new ClientLimits({
  trustProxy: trustProxySetting(),
  allow: parseAddressList(process.env.RATE_LIMIT_ALLOWLIST),
  limits: {
    query: setting("RATE_LIMIT_QUERY", 40, { max: 100_000 }),
    render: setting("RATE_LIMIT_RENDER", 30, { max: 100_000 }),
    media: setting("RATE_LIMIT_MEDIA", 600, { max: 1_000_000 })
  }
});
const media = new MediaProxy({ maxBytes: setting("MEDIA_CACHE_MB", 64, { max: 4096 }) * megabyte });
const bodyBudget = new ByteBudget(setting("REQUEST_MEMORY_MB", 128, { min: 40, max: 8192 }) * megabyte);
let renderer;

const server = createTweetToasterServer({
  provider,
  jobs,
  snapshots,
  media,
  limits,
  bodyBudget,
  publicDir,
  renderBot: (payload, options) => renderer.render(payload, options)
});

server.listen(port, host, () => {
  const browserHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  renderer = new BotRenderer({
    origin: `http://${browserHost}:${port}`,
    cacheDir,
    maxHeight: setting("RENDER_MAX_HEIGHT", 20000, { min: 360, max: 32000 })
  });
  console.log(`TweetToaster listening on http://${host}:${port}`);
});

// A stray rejection outside a request is a bug worth a log line, but not worth
// dropping every queued job and open editing session of a public service.
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled rejection", reason);
});

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down`);
  server.close();
  // Disconnect direct HTTP work as well as aborting queued jobs. Wait for the
  // renderer to reap its owned Chromium process before the parent exits.
  server.closeAllConnections();
  limits.close();
  await Promise.all([jobs.close(), renderer?.close()]);
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
