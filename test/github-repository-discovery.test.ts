import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { githubApi } from "../src/connectors/github-read";
import { discoveryAsked, repositoryCandidates } from "../src/connectors/github-discovery";
import { grantHolds } from "../src/connectors/github-grant";
import type { ToolContext } from "../src/connectors/types";
import { CHAT_APP, ORG, TENANT, PRIVATE, PUBLIC, authorised, setupGithubWorld, someone, useGithubInstallation, world, registry } from "./github-world";

describe("repository discovery", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation("77");

  it.each(["", "github-read-shadow", "github-read"])("filters both discovery routes to the current requester with declarations %s", async mode => {
    const person = someone();
    await authorised(person);
    world.repos.get(PRIVATE)!.members.push(person.account);
    const other = "other/core";
    world.repos.set(other, { id: 301, full_name: other, private: true, installation: "88", members: [] });
    world.hiddenFrom.add(other + ":" + person.account);
    const read = vi.fn();
    const holds: { condition: string; generation: number }[] = [];
    const context = { env: { ...env, CONNECTOR_DECLARATIONS: mode }, scope: { tenant: TENANT, kind: "user", id: person.openId },
      origin: { app_id: CHAT_APP, tenant_key: ORG }, person: person.openId, sessionKey: "dm", callId: "read",
      unsteered: async () => true, protectRead: (guard: typeof holds[number]) => holds.push(guard), identified: read } as unknown as ToolContext;
    const scopes: string[] = [];
    const original = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const search = url.pathname === "/search/repositories";
      if (!search && url.pathname !== "/user/installations/77/repositories") return original(input, init);
      expect(new Headers(init?.headers).get("authorization")).toMatch(/^Bearer /);
      scopes.push(url.pathname);
      const rows = [PRIVATE, other].map(repo => ({ ...world.repos.get(repo), description: "private fixture metadata" }));
      return Response.json({ [search ? "items" : "repositories"]: rows, total_count: rows.length });
    });
    try {
      for (const path of ["/search/repositories?q=core", "/installation/repositories"]) {
        const result = await githubApi.run(context, { repo: "", path, method: "GET", body: null });
        expect(result).toEqual({ candidates: [PRIVATE], complete: true, rate_limited: false, scope: "requester-visible tenant installations" });
      }
      expect(scopes).toEqual(["/search/repositories", "/user/installations/77/repositories"]);
      expect(read).not.toHaveBeenCalled();
      expect(holds).toHaveLength(2);
      world.hiddenFrom.add(PRIVATE + ":" + person.account);
      expect((await grantHolds(context.env, context.scope, holds[0].condition, holds[0].generation))?.state).toBe("gone");
    } finally { spy.mockRestore(); }
  });

  it("returns every readable exact-name candidate without nominating one, and only public names in an external group", async () => {
    const person = someone();
    await authorised(person);
    const chat = "fixture-group";
    const context = { env, scope: { tenant: TENANT, kind: "chat", id: chat }, person: person.openId,
      origin: { app_id: CHAT_APP, tenant_key: ORG }, sessionKey: "group", callId: "find",
      unsteered: async () => true, protectRead: vi.fn() } as unknown as ToolContext;
    const another = "garden/core";
    world.repos.set(another, { id: 303, full_name: another, private: false, members: [], installation: "88" });
    await registry().linkGithubInstallation("88", TENANT);
    const original = globalThis.fetch;
    let token: string | null = null;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (new URL(String(input)).pathname !== "/search/repositories") return original(input, init);
      token = new Headers(init?.headers).get("authorization");
      return Response.json({ items: [world.repos.get(PRIVATE), world.repos.get(another)], total_count: 2 });
    });
    try {
      const query = { method: "GET", repo: "", path: "/search/repositories?q=core", body: null };
      expect(await githubApi.run(context, query)).toMatchObject({ candidates: [PRIVATE, another], complete: true });
      expect(token).toBeTruthy();
      world.external.add(chat);
      expect(await githubApi.run(context, query)).toMatchObject({ candidates: [another], scope: "public" });
      expect(token).toBeNull();
      expect(await githubApi.run(context, { ...query, path: "/installation/repositories" })).toHaveProperty("error");
    } finally { spy.mockRestore(); }
  });

  it("keeps a public match outside tenant coverage from becoming a complete empty search", async () => {
    const person = someone();
    await authorised(person);
    const row = world.repos.get("other/thing")!;
    world.readHook = path => path === "/search/repositories" ? Response.json({ items: [row], total_count: 1 }) : undefined;
    const ctx = { env, scope: { tenant: TENANT, kind: "user", id: person.openId }, person: person.openId,
      origin: { app_id: CHAT_APP, tenant_key: ORG }, unsteered: async () => true, protectRead: vi.fn() } as unknown as ToolContext;
    const args = { method: "GET", repo: "", path: "/search/repositories?q=thing" };
    expect(await githubApi.run(ctx, args)).toMatchObject({ candidates: [], complete: false, note: expect.stringContaining("is:public") });
    expect(await githubApi.run(ctx, { ...args, path: args.path + "+is:public" })).toMatchObject({ candidates: ["other/thing"], complete: true });
  });

  it("reports partial, paginated and rate-limited searches without returning private public-search rows", async () => {
    const ask = discoveryAsked("", "/search/repositories?q=core+is%3Apublic")!;
    const get = vi.fn().mockResolvedValueOnce({ status: 200, body: { items: [
      { full_name: PRIVATE, id: 1, private: true }, { full_name: "another/core", id: 2, private: false },
    ], total_count: 10 }, pagination: { more: true } }).mockResolvedValueOnce({ status: 429, limited: true });
    expect(await repositoryCandidates(ask, [], get)).toEqual({ candidates: [{ repo: "another/core", id: 2, public: true }], complete: false, limited: true });
    expect(get.mock.calls.map(([path]) => new URL(path, "https://api.github.com").searchParams.get("page"))).toEqual(["1", "2"]);
    expect(discoveryAsked(PUBLIC, "/installation/repositories")).toBeUndefined();
    expect(discoveryAsked("", "/search/code?q=core")).toBeUndefined();
  });

  it("refuses discovery by a timer, a steered request or a repository conversation before making a request", async () => {
    const person = someone().openId;
    const context = { env, scope: { tenant: TENANT, kind: "user", id: person }, person, origin: { app_id: CHAT_APP, tenant_key: ORG }, unsteered: async () => true };
    const fetch = vi.spyOn(globalThis, "fetch");
    try {
      for (const change of [{ delegated: {} }, { unsteered: async () => false }, { scope: { tenant: TENANT, kind: "repo", id: PRIVATE } }]) {
        expect(await githubApi.run({ ...context, ...change } as unknown as ToolContext, { repo: "", path: "/installation/repositories" })).toHaveProperty("error");
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally { fetch.mockRestore(); }
  });
});
