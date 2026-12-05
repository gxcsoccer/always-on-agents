import { prepareGithubTriggers } from "../src/connectors/github-trigger-dispatch";
import { githubDispatchModes } from "../src/connectors/github-dispatch-modes";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { offeredFor, toolsOn } from "../src/connectors";
import { githubConnector, handleGithubWebhook } from "../src/connectors/github";
import { githubDispatch, githubDispatchMode, githubWriteDispatch, githubWriteMode } from "../src/connectors/github-dispatch";
import { githubPins } from "../src/connectors/github-declarations";
import { githubApi } from "../src/connectors/github-read";
import type { Env } from "../src/env";
import type { InboundEvent, Target } from "../src/events";
import type { ToolContext } from "../src/connectors/types";
import { assertConnectorParity } from "./assert-connector-parity";
import { CHAT_APP, ORG, PUBLIC, TENANT, setupGithubWorld, someone, useGithubInstallation } from "./github-world";

declare const __TEST_GITHUB_DISPATCH__: string;
const modes = ["", "github-read-shadow", "github-read", "github-read,github-write"] as const;
const settings = (mode: string) => ({ ...env, CONNECTOR_DECLARATIONS: mode } as unknown as Env);
afterEach(() => vi.restoreAllMocks());

describe("GitHub read cutover", () => {
  assertConnectorParity();
  beforeEach(setupGithubWorld);
  useGithubInstallation("77");

  it("offers the same public schemas and permitted tools and returns the same visible data from exactly one pull read", async () => {
    const person = someone().openId;
    const scope = { tenant: TENANT, kind: "user" as const, id: person };
    const origin = { app_id: CHAT_APP, tenant_key: ORG };
    const path = "/repos/" + PUBLIC + "/pulls/8";
    const transport = globalThis.fetch;
    const calls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      calls.push((init?.method ?? "GET") + " " + url.pathname);
      if (url.pathname === path) return Promise.resolve(Response.json({ number: 8, issue_fields: ["restricted"] }));
      return transport(input, init);
    });
    const binding = vi.spyOn(githubPins.github_api, "nativeForOwner");
    async function run(mode: string) {
      const config = settings(mode);
      const before = binding.mock.calls.length;
      calls.length = 0;
      const listed = toolsOn(config, "github").map(({ name, parameters }) => ({ name, parameters }));
      const event: InboundEvent = { source: "feishu", source_id: "event", kind: "message", session_key: "place",
        principal: { kind: "human", id: person, explicit: true }, data: { direct: true, origin } };
      const permitted = await offeredFor(config, event);
      const unavailable = await offeredFor(config, { ...event, data: {} });
      const outcomes: string[] = [];
      const context = { env: config, scope, person, origin, said: [], recent: [], callId: "read", sessionKey: event.session_key,
        outcome: (state: string) => outcomes.push(state) } as ToolContext;
      const read = listed.find(t => t.name === "github_api")!;
      const execute = toolsOn(config, "github").find(t => t.name === read.name)!.run;
      const value = await execute(context, { repo: PUBLIC, method: "get", path, body: "ignored on the public GET facade" });
      const refused = await execute(context, { repo: PUBLIC, path: "/user" });
      expect(binding.mock.calls.length - before).toBe(mode ? 2 : 0);
      expect(calls.filter(call => call === "GET " + path)).toHaveLength(1);
      return { listed, permitted, unavailable, value, refused, outcomes, calls: [...calls] };
    }
    const previous = await run("");
    expect(previous.permitted).toContain("github_api");
    expect(previous.unavailable).not.toContain("github_read");
    expect(previous.value).toEqual({ by: "installation", status: 200, body: { number: 8 } });
    expect(previous.refused).toHaveProperty("error");
    for (const mode of modes.slice(1)) expect(await run(mode)).toEqual(previous);
  });

  it("preserves signed-event deduplication, reply routing, posted text, call count and receipt", async () => {
    const payload = { repository: { full_name: PUBLIC }, action: "completed",
      workflow_run: { id: 9, conclusion: "failure", name: "build", pull_requests: [{ number: 8 }] } };
    const raw = JSON.stringify(payload), secret = "webhook-fixture";
    const bytes = new TextEncoder();
    const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes.encode(raw)));
    const signature = "sha256=" + Array.from(mac, b => b.toString(16).padStart(2, "0")).join("");
    async function run(mode: string) {
      const inbox = new Map<string, InboundEvent>();
      const config = { ...settings(mode), GITHUB_APP_ID: "", GITHUB_APP_PRIVATE_KEY: "",
        REGISTRY: { getByName: () => ({ githubRepo: () => ({ tenant: TENANT, secret }) }) },
        BRAIN: { getByName: () => ({ ingest(event: InboundEvent) {
          const duplicate = inbox.has(event.source_id);
          inbox.set(event.source_id, event);
          return { duplicate };
        } }) } } as unknown as Env;
      async function receive(delivery: string, digest: string) {
        const request = new Request("https://agent.test/webhook", { method: "POST", body: raw, headers: {
          "x-github-event": "workflow_run", "x-github-delivery": delivery, "x-hub-signature-256": digest } });
        const response = await handleGithubWebhook(request, config);
        return { status: response.status, body: await response.json() };
      }
      const failed = await receive("first", "invalid");
      expect(inbox.size).toBe(0);
      const first = await receive("first", signature);
      const replay = await receive("second", signature);
      expect(inbox.size).toBe(1);
      const [event] = inbox.values();
      const calls: string[] = [], posted: string[] = [];
      let claims = 0;
      const transport = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        calls.push((init?.method ?? "GET") + " " + path);
        if (!init?.method || init.method === "GET") return Response.json([]);
        posted.push(JSON.parse(String(init.body)).body);
        return Response.json({ id: 17 }, { status: 201 });
      });
      try {
        const receipt = await githubConnector.channel!.deliver(config, { kind: "repo", tenant: TENANT, id: PUBLIC }, event.reply_to as Target,
          { id: 1, idem: "delivery", text: "Checked the build.", claimGithubDelivery: async () => { claims++; } });
        expect(claims).toBe(1);
        expect(posted).toHaveLength(1);
        return { failed, first, replay, event, calls, posted, receipt };
      } finally { transport.mockRestore(); }
    }
    const previous = await run("");
    expect(previous.failed.status).toBe(401);
    expect(previous.replay.body).toMatchObject({ duplicate: true });
    expect(previous.event.reply_to?.address.number).toBe("8");
    expect(previous.receipt).toMatchObject({ subject: "github:comment:17" });
    for (const mode of modes.slice(1)) expect(await run(mode)).toEqual(previous);
  });
});

it("uses the selected plan and exposes metadata-only differences to the parity assertion", async () => {
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const native = vi.fn(() => "native"), candidate = vi.fn(() => "candidate");
  expect(await githubDispatch(settings("github-read-shadow"), "resolve", native, candidate)).toBe("native");
  expect(await githubDispatch(settings("github-read"), "resolve", native, candidate)).toBe("candidate");
  expect(warnings.mock.calls).toEqual(Array(2).fill([JSON.stringify({ connector_authority: "shadow", port: "resolve", mismatch: true })]));
  const combined = settings("github-write, github-read");
  expect(await githubDispatch(combined, "resolve", native, candidate)).toBe("candidate");
  expect(await githubWriteDispatch(combined, "send", native, candidate)).toBe("candidate");
  const mixed = settings("github-read,github-write-shadow");
  expect(githubDispatchMode(mixed)).toBe("github-read");
  expect(githubWriteMode(mixed)).toBe("github-write-shadow");
});

it("falls back across the whole list and reports invalid configuration only once per isolate", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const native = vi.fn(() => "native"), declared = vi.fn(() => "declared");
  for (const value of ["unknown", "github-read,unknown", "github-write,", "github-read,,github-write",
    "github-read,github-read-shadow", "github-write-shadow,github-write", "github-triggers,github-triggers-shadow"]) {
    const config = settings(value);
    expect(await githubDispatch(config, "resolve", native, declared)).toBe("native");
    expect(await githubWriteDispatch(config, "send", native, declared)).toBe("native");
    expect(await prepareGithubTriggers(config)).toBeUndefined();
    expect(githubDispatchModes(value)).toEqual({ read: "off", write: "off", triggers: "off" });
  }
  for (const malformed of [null, false, {}, 42]) {
    expect(githubDispatchModes(malformed)).toEqual({ read: "off", write: "off", triggers: "off" });
  }
  expect(declared).not.toHaveBeenCalled();
  expect(error.mock.calls).toEqual([[JSON.stringify({ event: "invalid_connector_declarations", reason: "unknown_entry", fallback: "native" })]]);
  expect(githubDispatchModes("github-triggers,github-write-shadow,github-read")).toEqual({ read: "github-read", write: "github-write-shadow", triggers: "github-triggers" });
});

it("honors the Worker binding for the whole existing suite", async () => {
  const config = env as unknown as Env;
  expect(config.CONNECTOR_DECLARATIONS).toBe(__TEST_GITHUB_DISPATCH__);
  const binding = vi.spyOn(githubPins.github_api, "nativeForOwner");
  await githubApi.run({ env: config } as ToolContext, { repo: "", path: "" });
  expect(binding).toHaveBeenCalledTimes(githubDispatchMode(config) === "off" ? 0 : 1);
});

it("contains a failed pre-cutover observation and fails closed if that binding is serving", async () => {
  const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(githubPins.github_api, "nativeForOwner").mockImplementation(() => { throw new Error("unavailable"); });
  const args = { repo: "", path: "" };
  const baseline = await githubApi.run({ env: settings("") } as ToolContext, args);
  await expect(githubApi.run({ env: settings("github-read-shadow") } as ToolContext, args)).resolves.toEqual(baseline);
  await expect(githubApi.run({ env: settings("github-read") } as ToolContext, args)).rejects.toThrow("unavailable");
  expect(warning.mock.calls.map(([line]) => JSON.parse(line))).toEqual([
    { connector_authority: "shadow", error: "observer_failed" },
    { connector_authority: "shadow", port: "github_api", mismatch: true },
  ]);
});
