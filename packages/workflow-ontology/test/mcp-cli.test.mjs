import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const serverBin = resolve(pkgRoot, "bin", "mcp-server.mjs");

function startMcpClient(args, command = process.execPath) {
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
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

test("Pi package manifest and agentskills.io SKILL.md stay valid without polluting repo root .agents/skills", () => {
  const pkg = JSON.parse(readFileSync(resolve(pkgRoot, "package.json"), "utf8"));
  assert.ok(pkg.keywords.includes("pi-package"));
  assert.ok(existsSync(resolve(pkgRoot, pkg.bin["workflow-ontology-mcp"])));
  for (const ext of pkg.pi.extensions) assert.ok(existsSync(resolve(pkgRoot, ext)));
  for (const dir of pkg.pi.skills) assert.ok(existsSync(resolve(pkgRoot, dir, "workflow-ontology", "SKILL.md")));

  // Keep the skill strictly under packages/workflow-ontology/skills/ so repo coding agents are not auto-triggered.
  assert.equal(existsSync(resolve(repoRoot, ".agents", "skills", "workflow-ontology", "SKILL.md")), false);

  const pkgSkill = readFileSync(resolve(pkgRoot, "skills", "workflow-ontology", "SKILL.md"), "utf8");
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
    const c1 = startMcpClient([serverBin, "--workspace", "ci-stdio", "--state", statePath]);
    const init = await c1.request(1, "initialize", {
      protocolVersion: "2025-03-26",
      clientInfo: { name: "ci-harness", version: "1.0.0" },
    });
    assert.equal(init.result.protocolVersion, "2025-03-26");
    assert.equal(init.result.serverInfo.name, "workflow-ontology");
    c1.notify("notifications/initialized");

    const tools = await c1.request(2, "tools/list");
    assert.equal(tools.result.tools.length, 7);
    assert.ok(tools.result.tools.some((t) => t.name === "ontology_search_tools"));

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
    const search = await c1.request(4, "tools/call", {
      name: "ontology_search_tools",
      arguments: { query: "search docs", topK: 5 },
    });
    assert.equal(search.result.isError, undefined);
    assert.equal(search.result.structuredContent.tools[0].key, "docs_search");
    await c1.close();

    // Session 2: Pi stateless 2026-07-28 server/discover reads back persisted snapshot from disk
    const c2 = startMcpClient([serverBin, "--workspace", "ci-stdio", "--state", statePath]);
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

test("bin/mcp-server.mjs moves a corrupt state file aside before saving fresh state", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "aoa-mcp-corrupt-"));
  const statePath = join(tmpDir, "state.json");
  const corruptPayload = "{not valid json\n";
  try {
    writeFileSync(statePath, corruptPayload, "utf8");
    const client = startMcpClient([serverBin, "--workspace", "corrupt-recovery", "--state", statePath]);
    const reg = await client.request(1, "tools/call", {
      name: "ontology_register_assets",
      arguments: {
        sources: [{ id: "mcp:fresh", kind: "mcp", tools: [{ name: "items_list" }] }],
      },
    });
    assert.equal(reg.result.isError, undefined);
    await client.close();

    const files = readdirSync(tmpDir);
    const backups = files.filter((f) => f.startsWith("state.json.corrupt-"));
    assert.equal(backups.length, 1);
    assert.equal(readFileSync(join(tmpDir, backups[0]), "utf8"), corruptPayload);

    const saved = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(saved.workspaceId, "corrupt-recovery");
    assert.equal(saved.sources.length, 1);
    assert.equal(saved.sources[0].id, "mcp:fresh");
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Pi extension registers workflow-ontology MCP server and /ontology command cleanly", async () => {
  const extPath = resolve(pkgRoot, "extensions", "pi-workflow-ontology.ts");
  const tmpDir = mkdtempSync(join(tmpdir(), "aoa-pi-ext-"));
  const prevState = process.env.WORKFLOW_ONTOLOGY_STATE;
  const prevWs = process.env.WORKFLOW_ONTOLOGY_WORKSPACE;
  const statePath = join(tmpDir, "pi-state.json");
  process.env.WORKFLOW_ONTOLOGY_STATE = statePath;
  process.env.WORKFLOW_ONTOLOGY_WORKSPACE = "pi-ext-test";

  try {
    const mod = await import(pathToFileURL(extPath).href);
    const registeredServers = [];
    const registeredCommands = new Map();
    mod.default({
      registerMcpServer(name, config) {
        registeredServers.push({ name, config });
      },
      registerCommand(name, options) {
        registeredCommands.set(name, options);
      },
    });

    assert.equal(registeredServers.length, 1);
    const [{ name, config }] = registeredServers;
    assert.equal(name, "workflow-ontology");
    assert.equal(config.command, process.execPath);
    assert.equal(config.exposure, "direct");
    assert.equal(config.args[0], serverBin);

    // Spawn the exact MCP server command registered by the Pi extension and verify 2026-07-28 handshake
    const client = startMcpClient(config.args, config.command);
    const discover = await client.request(1, "server/discover");
    assert.ok(discover.result.supportedVersions.includes("2026-07-28"));
    assert.equal(discover.result._meta["io.modelcontextprotocol/serverInfo"].name, "workflow-ontology");
    const tools = await client.request(2, "tools/list");
    assert.equal(tools.result.tools.length, 7);
    await client.close();

    // Verify /ontology command notifications for missing, clean, and stale state files
    const cmd = registeredCommands.get("ontology");
    assert.ok(cmd);
    const notices = [];
    const ctx = {
      cwd: tmpDir,
      ui: {
        notify(message, level = "info") {
          notices.push({ message, level });
        },
      },
    };
    await cmd.handler("", ctx);
    assert.match(notices[0].message, /No ontology snapshot yet/);
    assert.equal(notices[0].level, "info");

    writeFileSync(
      statePath,
      JSON.stringify({
        workspaceId: "pi-ext-test",
        sources: [{ id: "mcp:a" }],
        objects: [{ id: "github:repo/a/b" }],
        links: [{ id: "l1", status: "verified" }, { id: "l2", status: "stale" }],
      }),
      "utf8",
    );
    await cmd.handler("", ctx);
    assert.match(notices[1].message, /1 source\(s\), 1 object\(s\), 2 link\(s\), 1 stale/);
    assert.equal(notices[1].level, "warning");
  } finally {
    if (prevState === undefined) delete process.env.WORKFLOW_ONTOLOGY_STATE;
    else process.env.WORKFLOW_ONTOLOGY_STATE = prevState;
    if (prevWs === undefined) delete process.env.WORKFLOW_ONTOLOGY_WORKSPACE;
    else process.env.WORKFLOW_ONTOLOGY_WORKSPACE = prevWs;
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
