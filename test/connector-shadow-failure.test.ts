import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { GitHubOperations } from "../src/brain/github-operations";
import { BrainStore } from "../src/brain/store";
import { comparePolicy, evaluatePolicy } from "../src/connector-policy";
import { shadow } from "../src/connector-shadow";
import { grantName } from "../src/connectors/github-grant";
import { githubApi, githubRead } from "../src/connectors/github-read";
import type { OperationRequest } from "../src/connectors/github-operation";
import type { ToolContext } from "../src/connectors/types";
import {
  authorised,
  CHAT_APP,
  ORG,
  PUBLIC,
  reported,
  setupGithubWorld,
  someone,
  TENANT,
  world,
} from "./github-world";

vi.mock("../src/connector-policy", async (original) => {
  const real = await original<typeof import("../src/connector-policy")>();
  return { ...real, comparePolicy: vi.fn(real.comparePolicy), evaluatePolicy: vi.fn(real.evaluatePolicy) };
});
function breakObserver() {
  vi.mocked(comparePolicy).mockImplementationOnce(() => {
    throw new Error("sensitive observation");
  });
}
const diagnostic = JSON.stringify({ connector_authority: "shadow", error: "observer_failed" });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("keeps a valid offer pending and returns its one native claim ticket when both observations throw", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  const who = { tenant: "op", chat_app_id: "app", tenant_key: "org", open_id: "subject" };
  const personal = { account: 17, generation: 1, mark: "mark", grant: await grantName(who) };
  const request: OperationRequest = {
    id: "gh-op:" + "a".repeat(64),
    repo: "acme/demo",
    repoId: 55,
    number: 7,
    op: { kind: "close", object: "issue", id: 70, state: "open" },
    personal,
    origin: {
      brain: "op:chat:group",
      session: "s",
      person: who.open_id,
      app: "app",
      org: "org",
      basis: ["feishu:message:original"],
      call: "call",
      target: { connector: "feishu", address: { app_id: "app", chat_id: "group" } },
    },
  };
  const bindings = {
    ...env,
    BRAIN: { getByName: () => ({ githubBasisStands: async () => true }) },
    GITHUB_GRANTS: { getByName: () => ({ sees: async () => ({ ...personal, push: true }) }) },
  } as any;
  await runInDurableObject((env as any).BRAIN.getByName("op:repo:acme/demo"), async (_, ctx) => {
    const store = new BrainStore(ctx);
    const live = new GitHubOperations(store, { ...bindings, CONNECTOR_DECLARATIONS: "github-write" });
    vi.mocked(evaluatePolicy).mockImplementationOnce(() => { throw Error("unavailable policy"); });
    await expect(live.open(request)).rejects.toThrow("unavailable policy");
    expect(live.row(request.id)).toBeUndefined();
    log.mockClear();
    const ops = new GitHubOperations(store, bindings);
    breakObserver();
    expect(await ops.open(request)).toBe(true);
    expect(ops.row(request.id).phase).toBe("pending");
    expect(log.mock.calls).toEqual([[diagnostic]]);
    expect(
      await ops.chat({ id: request.id, ...request.origin, event: "card:press", button: "approve" }),
    ).toBe("approved");
    breakObserver();
    const book = vi.fn(() => true);
    expect(await ops.claim(request.id, async () => ({ ok: "original ticket" }), book)).toEqual({
      ok: "original ticket",
    });
    expect(ops.row(request.id).phase).toBe("claimed");
    expect(book).toHaveBeenCalledExactlyOnceWith("original ticket");
    expect(log.mock.calls).toEqual([[diagnostic], [diagnostic]]);
    expect(await ops.claim(request.id, async () => ({ ok: "second" }), book)).toHaveProperty("not");
    expect(book).toHaveBeenCalledTimes(1);
  });
});

it("keeps the single label write, its native receipt and the public issue read when the policy comparison throws", async () => {
  await setupGithubWorld();
  const ann = someone();
  await authorised(ann);
  reported(PUBLIC, 5, "Original title");
  const ctx = {
    env,
    scope: { tenant: TENANT, kind: "user", id: ann.openId },
    origin: { app_id: CHAT_APP, tenant_key: ORG },
    person: ann.openId,
    said: [{ text: PUBLIC + "#5 p1", data: {} }],
    recent: [],
    sessionKey: "session",
    callId: "edit",
    unsteered: async () => true,
    outcome: vi.fn(),
  } as ToolContext;
  const log = vi.spyOn(console, "warn").mockImplementation(() => {});
  breakObserver();
  const path = "/repos/" + PUBLIC + "/issues/5/labels";
  const result = await githubApi.run(ctx, { repo: PUBLIC, method: "POST", path, body: { labels: ["p1"] } });
  expect(result).toMatchObject({ done: true, number: 5, added: ["p1"] });
  expect(world.editWrites).toEqual([{ method: "POST", path, body: { labels: ["p1"] } }]);
  expect(log.mock.calls).toEqual([[diagnostic]]);
  breakObserver();
  const read = await githubRead.run({ ...ctx, callId: "read" }, { repo: PUBLIC, what: "issue", number: 5 });
  expect(read).toMatchObject({ number: 5, title: "Original title" });
  expect(world.editWrites).toHaveLength(1);
  expect(log.mock.calls).toEqual([[diagnostic], [diagnostic]]);
});

it("absorbs a rejected asynchronous observation even when reporting it also throws", async () => {
  const log = vi.spyOn(console, "warn").mockImplementation(() => {
    throw Error("unavailable sink");
  });
  await expect(
    shadow(async () => {
      throw Error("sensitive observation");
    }),
  ).resolves.toBeUndefined();
  expect(log).toHaveBeenCalledExactlyOnceWith(diagnostic);
});
