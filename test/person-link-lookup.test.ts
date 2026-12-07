import { afterEach, expect, it, vi } from "vitest";
import { liveChatName, LinkLookupUnavailable } from "../src/person-links/directory";
import { viewerLinkLookup } from "../src/person-links/lookup";
import type { Env } from "../src/env";

const who = { app: "cli_test", org: "t", subject: "ou_test" };
const entry = { issuer: "web", realm: "demo", subject: "web/me" };
function fixture(rpc: Record<string, unknown> = {}): Env {
  return {
    PERSON_IDENTITY_LINKING: "demo",
    REGISTRY: {
      getByName: () => ({
        feishuApp: async () => ({ token: "fixture", token_expires_at: Date.now() + 3600000 }),
        ...rpc,
      }),
    },
  } as unknown as Env;
}
afterEach(() => vi.unstubAllGlobals());
it("propagates temporary directory, token and registry failures as unavailable", async () => {
  vi.stubGlobal("fetch", async () => new Response(null, { status: 503 }));
  await expect(liveChatName(fixture(), who)).rejects.toMatchObject({
    name: "LinkLookupUnavailable",
    reason: "temporary",
  });
  await expect(
    liveChatName(
      fixture({
        feishuApp: async () => {
          throw Error("unavailable");
        },
      }),
      who,
    ),
  ).rejects.toBeInstanceOf(LinkLookupUnavailable);
  await expect(
    viewerLinkLookup(
      fixture({
        viewerLinkResult: async () => {
          throw Error("disconnected");
        },
      }),
    )("demo", entry),
  ).rejects.toMatchObject({ reason: "temporary" });
});
it("preserves permission failures across the RPC boundary for the caller", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ code: 99991672 }));
  await expect(liveChatName(fixture(), who)).rejects.toMatchObject({
    name: "LinkLookupUnavailable",
    reason: "permission",
  });
  await expect(
    viewerLinkLookup(fixture({ viewerLinkResult: async () => ({ failure: "permission" }) }))("demo", entry),
  ).rejects.toMatchObject({ name: "LinkLookupUnavailable", reason: "permission" });
});
it("returns null for a positively ineligible member or an absent live link", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ code: 0, data: { user: { open_id: who.subject, status: { is_resigned: true } } } }),
  );
  expect(await liveChatName(fixture(), who)).toBeNull();
  expect(
    await viewerLinkLookup(fixture({ viewerLinkResult: async () => ({ link: null }) }))("demo", entry),
  ).toBeNull();
});
it("accepts a readable name when the tenant does not expose employment status", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ code: 0, data: { user: { open_id: who.subject, union_id: "on_test", name: "测试成员" } } }),
  );
  expect(await liveChatName(fixture(), who)).toBe("测试成员");
});
it("still requires activation when the status is exposed, and a name either way", async () => {
  vi.stubGlobal("fetch", async () =>
    Response.json({ code: 0, data: { user: { open_id: who.subject, name: "测试成员", status: {} } } }),
  );
  await expect(liveChatName(fixture(), who)).rejects.toMatchObject({ reason: "permission" });
  vi.stubGlobal("fetch", async () => Response.json({ code: 0, data: { user: { open_id: who.subject } } }));
  await expect(liveChatName(fixture(), who)).rejects.toMatchObject({ reason: "permission" });
});
