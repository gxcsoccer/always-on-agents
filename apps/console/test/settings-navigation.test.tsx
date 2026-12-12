import { describe, expect, it } from "vitest";
import { returnToWork, settingsOrigin } from "../src/settings-navigation";

describe("回到工作", () => {
  const root = "/a/acme";
  const settings = root + "/settings";
  const origin = root + "/works?view=trace&page=4&filter=a%3Fb";
  it("retains the workspace address across settings tabs and a reload", () => {
    const first = settingsOrigin(origin, settings, "viewer", null);
    const next = settingsOrigin(settings, settings + "/github?tab=members", "viewer", first);
    const tools = settingsOrigin(settings + "/github", settings + "/tools", "viewer", next);
    expect(returnToWork(structuredClone(next), "viewer", "acme")).toBe(origin);
    expect(returnToWork(structuredClone(tools), "viewer", "acme")).toBe(origin);
  });
  it.each([
    "/a/acme/works/fca7f579-f439-454d-bf70-9e6b300e1840?view=bench",
    "/a/acme?place=feishu-review&directoryPage=2",
    "/a/acme?turn=42&scope=web",
  ])("restores a detail, directory or conversation address %s", (address) => {
    expect(returnToWork(settingsOrigin(address, settings, "viewer", null), "viewer", "acme")).toBe(address);
  });
  it("uses the current workspace on direct entry or an unrelated history entry", () => {
    for (const address of ["//external.invalid", "/a/other", "/a/acme/settings", "/a/acme/unknown"]) {
      expect(returnToWork({ viewer: "viewer", address }, "viewer", "acme")).toBe(root);
    }
    expect(returnToWork({ viewer: "other", address: origin }, "viewer", "acme")).toBe(root);
    expect(returnToWork(undefined, "viewer", "acme")).toBe(root);
    expect(settingsOrigin(origin, "/a/other/settings", "viewer", null)).toBeUndefined();
  });
});
