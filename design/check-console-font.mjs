import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

// In CI verify the built site. Pass its origin to check the same assets after deployment.
const dist = new URL("../apps/console/dist/", import.meta.url);
const root = process.argv[2] ? new URL("/", process.argv[2]) : dist;
async function bytes(url) {
  if (url.protocol === "file:") return readFile(fileURLToPath(url));
  assert.equal(url.origin, root.origin, "Console fonts must be served by the workspace origin");
  const response = await fetch(url, { redirect: "error" });
  assert.equal(response.status, 200, url.href);
  return Buffer.from(await response.arrayBuffer());
}
function asset(path, base) {
  return path.startsWith("/") ? new URL(path.slice(1), root) : new URL(path, base);
}
const page = new URL("index.html", root);
const html = (await bytes(page)).toString();
const links = Array.from(html.matchAll(/<link\b[^>]*>/gi), ([tag]) => tag)
  .filter(tag => /rel=["']stylesheet["']/i.test(tag))
  .map(tag => tag.match(/href=["']([^"']+)["']/i)?.[1]).filter(Boolean);
const font = await readFile(new URL("../apps/console/src/assets/inter/InterVariable.woff2", import.meta.url));
let found = false;
for (const path of links) {
  const sheet = asset(path, page);
  const rules = postcss.parse((await bytes(sheet)).toString());
  for (const rule of rules.nodes.filter(node => node.type === "atrule" && node.name === "font-face")) {
    const fields = Object.fromEntries(rule.nodes.filter(node => node.type === "decl").map(node => [node.prop,node.value]));
    if (fields["font-family"]?.replaceAll(/["']/g,"") !== "Inter") continue;
    const location = fields.src?.match(/url\(\s*["']?([^)'"]+)["']?\s*\)/)?.[1];
    assert.ok(location, "Inter needs a local font URL");
    const served = await bytes(asset(location, sheet));
    assert.equal(served.subarray(0,4).toString(), "wOF2");
    assert.ok(served.equals(font), "Served Inter differs from the licensed source");
    console.log("Inter WOFF2", served.length, "bytes", createHash("sha256").update(served).digest("hex").slice(0,12));
    found = true;
  }
}
assert.ok(found, "Console stylesheet does not load Inter");
assert.match((await bytes(new URL("licenses/Inter-OFL.txt", root))).toString(), /SIL OPEN FONT LICENSE/i);
