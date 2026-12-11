import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const serverBin = resolve(pkgRoot, "bin", "mcp-server.mjs");

function startMcpClient(args) {
  const child = spawn(process.execPath, [serverBin, ...args], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const msg = JSON.parse(trimmed);
    const waiter = pending.get(msg.id);
    if (waiter) {
      pending.delete(msg.id);
      waiter(msg);
    }
  });
  return {
    request(id, method, params = {}) {
      return new Promise((resolvePromise, rejectPromise) => {
        const timer = setTimeout(() => rejectPromise(new Error(`MCP timeout on ${method}`)), 5000);
        pending.set(id, (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    async close() {
      rl.close();
      child.stdin.end();
      await new Promise((r) => child.once("exit", r));
    },
  };
}

test("standalone MCP bundle matches TypeScript source", () => {
  const out = execFileSync(process.execPath, [resolve(pkgRoot, "scripts", "build-mcp.mjs"), "--check"], {
    encoding: "utf8",
  });
  assert.match(out, /up to date/);
});

test("Pi package manifest and agentskills.io SKILL.md stay synced and public-safe", () => {
  const pkg = JSON.parse(readFileSync(resolve(pkgRoot, "package.json"), "utf8"));
  assert.ok(pkg.keywords.includes("pi-package"));
  assert.ok(existsSync(resolve(pkgRoot, pkg.bin["workflow-ontology-mcp"])));
  for (const ext of pkg.pi.extensions) assert.ok(existsSync(resolve(pkgRoot, ext)));
  for (const dir of pkg.pi.skills) assert.ok(existsSync(resolve(pkgRoot, dir, "workflow-ontology", "SKILL.md")));

  const pkgSkill = readFileSync(resolve(pkgRoot, "skills", "workflow-ontology", "SKILL.md"), "utf8");
  const repoSkill = readFileSync(resolve(repoRoot, ".agents", "skills", "workflow-ontology", "SKILL.md"), "utf8");
  assert.equal(pkgSkill, repoSkill);

  // agentskills.io frontmatter rules: name matches directory, lowercase alphanumeric+hyphens <= 64 chars
  assert.match(pkgSkill, /^---\nname: workflow-ontology\n/);
  const descMatch = /description:\s*>-?\n([\s\S]*?)\n[a-z-]+:/m.exec(pkgSkill);
  assert.ok(descMatch && descMatch[1].trim().length > 40 && descMatch[1].trim().length <= 1024);
});

test("bin/mcp-server.mjs speaks stdio JSON-RPC (2025-03-26 & 2026-07-28) and persists state across restarts", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "aoa-mcp-test-"));
  const statePath = join(tmpDir, "state.json");
  try {
    // Session 1: standard initialize handshake (Claude Code / Codex / AGY / Pi auto)
    const c1 = startMcpClient(["--workspace", "ci-stdio", "--state", statePath]);
    const init = await c1.request(1, "initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "ci-harness", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "workflow-ontology");
    c1.notify("notifications/initialized");

    const tools = await c1.request(2, "tools/list");
    assert.equal(tools.result.tools.length, 6);

    const reg = await c1.request(3, "tools/call", {
      name: "ontology_register_assets",
      arguments: {
        sources: [
          {
            id: "skill:lark-doc",
            kind: "skill",
            tools: [
              { name: "docs_search", description: "Search docs" },
              { name: "docs_resource_delete", description: "Delete cover" },
            ],
          },
        ],
      },
    });
    assert.equal(reg.result.isError, undefined);
    await c1.close();

    // Session 2: Pi stateless 2026-07-28 server/discover reads back persisted snapshot from disk
    const c2 = startMcpClient(["--workspace", "ci-stdio", "--state", statePath]);
    const discover = await c2.request(1, "server/discover");
    assert.ok(discover.result.supportedVersions.includes("2026-07-28"));
    assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "workflow-ontology");

    const res = await c2.request(2, "resources/read", { uri: "ontology://workspace/snapshot" });
    const snap = JSON.parse(res.result.contents[0].text);
    assert.equal(snap.workspaceId, "ci-stdio");
    assert.equal(snap.sources.length, 1);
    assert.equal(snap.sources[0].id, "skill:lark-doc");
    await c2.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
