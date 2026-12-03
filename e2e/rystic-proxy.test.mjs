import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { simulator } from "./rystic-triage.mjs";
import { standins } from "./standins.mjs";

test("repeated GitHub pagination headers reach the worker-facing response", async (t) => {
  const next = '<https://api.github.com/items?page=2>; rel="next"';
  const last = '<https://api.github.com/items?page=4>; rel="last"';
  const upstream = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json", Link: [next, last] });
    res.end("[]");
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  t.after(() => upstream.close());
  const twin = simulator(upstream.address().port);
  const proxy = await standins();
  t.after(() => proxy.stop());
  proxy.useGithubTwin({
    handles: () => true,
    answer: (method, url) => twin.request(url.pathname, method, "fixture"),
  });
  const response = await fetch(proxy.origin + "/items", { headers: { "x-e2e-host": "api.github.com" } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("link"), next + ", " + last);
  assert.equal(response.headers.get("content-type"), "application/json");
  assert.deepEqual(await response.json(), []);
});
