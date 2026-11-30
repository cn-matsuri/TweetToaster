// A stand-in for the public post API, used only by the image smoke test so
// that it does not depend on a third-party service being reachable from CI.
import http from "node:http";
import { conversationPayload } from "../test/fixtures.mjs";

const port = Number(process.env.SMOKE_PROVIDER_PORT || 9099);
http.createServer((request, response) => {
  const match = request.url.match(/^\/2\/(?:conversation|status)\/(\d+)/);
  const payload = match ? conversationPayload(match[1]) : { code: 404, message: "not found" };
  // No avatars: the test must not wait on, or depend on, an image CDN either.
  for (const status of [payload.status, ...(payload.thread || []), ...(payload.replies || [])].filter(Boolean)) {
    status.author.avatar_url = "";
  }
  response.writeHead(match ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(payload));
}).listen(port, "0.0.0.0", () => console.log(`Smoke provider listening on ${port}`));
