import { expect, it, vi } from "vitest";
import { resolveViewerEntries } from "../src/person-identity";

it("keeps the signed-in entry as the only viewer before link storage is enabled", async () => {
  const web = { issuer: "web", realm: "example", subject: "web/member" };
  expect(await resolveViewerEntries("example", web)).toEqual([web]);
});

it("passes the authenticated entry and tenant to the lookup and keeps a counterpart in the second slot", async () => {
  const web = { issuer: "web", realm: "example", subject: "web/member" };
  const chat = { issuer: "feishu", realm: "example-app-org", subject: "member" };
  const lookup = vi.fn().mockResolvedValue(chat);
  const entries = await resolveViewerEntries("example", web, lookup);
  expect(lookup).toHaveBeenCalledExactlyOnceWith("example", web);
  expect(entries).toEqual([web, chat]);
});
