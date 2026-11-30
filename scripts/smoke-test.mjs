// Exercises a running TweetToaster the way a deployment is used: the page,
// the bundled templates, a real Chromium render through the Bot API, and a
// hostile request that must not take the service down.
//   node scripts/smoke-test.mjs http://127.0.0.1:8082
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";

const origin = (process.argv[2] || "http://127.0.0.1:8082").replace(/\/+$/, "");
const tweet = process.env.SMOKE_TWEET || "https://x.com/minatoaqua/status/1383771374183878658";

async function waitUntilHealthy() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`${origin}/api/health`);
      if (response.ok) return response.json();
    } catch {
      // The container is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${origin} did not become healthy within 60 seconds`);
}

const health = await waitUntilHealthy();
assert.equal(health.status, "ok");
console.log(`healthy: version ${health.version}`);

const home = await fetch(`${origin}/`);
assert.equal(home.status, 200);
assert.match(home.headers.get("content-security-policy") || "", /default-src 'self'/);
assert.match(await home.text(), /TweetToaster/);
const template = await fetch(`${origin}/template/matsuri.txt`);
assert.equal(template.status, 200);
assert.match(await template.text(), /\{T\}/);

const created = await fetch(`${origin}/api/auto`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ tweet, translate: "冒烟测试：中文、日本語、English 😀", template: "/template/matsuri.txt", noLikes: false })
});
assert.equal(created.status, 200, await created.clone().text());
const { task_id: taskId } = await created.json();
let task;
for (let attempt = 0; attempt < 6; attempt += 1) {
  task = await (await fetch(`${origin}/api/get_task=${taskId}?wait=20`)).json();
  if (task.state === "SUCCESS" || task.state === "FAILURE") break;
}
assert.equal(task.state, "SUCCESS", JSON.stringify(task));
const image = Buffer.from(await (await fetch(`${origin}/cache/${task.result}.png`)).arrayBuffer());
assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "the result is a PNG");
assert.equal(image.readUInt32BE(16), 1280, "the PNG is 1280 pixels wide");
assert.ok(image.readUInt32BE(20) > 300 && image.length > 10000, "the PNG has real content");
console.log(`rendered: ${task.result}.png, 1280x${image.readUInt32BE(20)}, ${image.length} bytes`);

// A request target no well-behaved client sends. The answer must be an HTTP
// error, and the service must still be there afterwards. Releases before
// 2.1.0 exit on this request, so it is never sent to one of those.
const [major, minor] = String(health.version).split(".").map(Number);
if (!(major > 2 || (major === 2 && minor >= 1))) {
  console.log(`smoke test passed (malformed-request check skipped: version ${health.version} predates the fix)`);
  process.exit(0);
}
const { hostname, port, protocol } = new URL(origin);
const statusLine = await new Promise((resolve) => {
  const send = () => socket.write(`GET //[/ HTTP/1.1\r\nHost: ${hostname}\r\nConnection: close\r\n\r\n`);
  const socket = protocol === "https:"
    ? tls.connect({ host: hostname, port: Number(port) || 443, servername: hostname, ALPNProtocols: ["http/1.1"] }, send)
    : net.connect(Number(port) || 80, hostname, send);
  let data = "";
  socket.on("data", (chunk) => { data += chunk; });
  socket.on("close", () => resolve(data.split("\r\n")[0]));
  socket.on("error", () => resolve("(socket error)"));
  socket.setTimeout(5000, () => { socket.destroy(); resolve("(no response)"); });
});
assert.match(statusLine, /^HTTP\/1\.1 4\d\d/, `malformed request was answered with: ${statusLine}`);
assert.equal((await (await fetch(`${origin}/api/health`)).json()).status, "ok", "still healthy after a malformed request");
console.log("smoke test passed");
