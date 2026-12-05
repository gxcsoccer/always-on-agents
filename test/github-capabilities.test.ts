import { describe, expect, it } from "vitest";
import { CAPABILITIES, TOKEN_PERMISSIONS, WATCH_EVENTS, guidanceEnabled, readiness, watchRequirements } from "../src/connectors/github-capabilities";
import { CI_EVENTS } from "../src/connectors/github-ci-events";
import type { Env } from "../src/env";
import type { WatchKind } from "../src/registry";

describe("GitHub capability guidance", () => {
  it("requires explicit deployment opt-in", () => {
    for (const flag of [undefined, "", "true", "0", "1"]) expect(guidanceEnabled({ GITHUB_CAPABILITY_GUIDANCE: flag } as Env)).toBe(flag === "1");
  });

  it("covers every watch and CI source and the permissions of the tokens used for writes", () => {
    for (const [kind, watch] of Object.entries(WATCH_EVENTS)) {
      const req = watchRequirements(kind as WatchKind, false, true);
      expect(req.event).toBe(watch.event);
      expect(req.permissions[watch.permission]).toBe("read");
      expect(watchRequirements(kind as WatchKind, true, false)).toEqual({ permissions: {} });
    }
    expect(watchRequirements("pr.comment", false, true).permissions).toEqual({ issues: "read", pull_requests: "read" });
    expect(new Set(Object.entries(CAPABILITIES).filter(([id]) => id.startsWith("ci.")).map(([,req]) => "event" in req && req.event))).toEqual(CI_EVENTS);
    expect(CAPABILITIES.review.permissions).toEqual({ pull_requests: "write" });
    expect(CAPABILITIES.push.permissions).toEqual({ contents: "write" });
    expect(CAPABILITIES.draft.permissions).toEqual({ contents: "write", pull_requests: "write" });
    for (const id of ["mention.issue","mention.pr","mention.comment","mention.line"] as const) expect(CAPABILITIES[id].permissions).toEqual(TOKEN_PERMISSIONS.answer);
  });

  it("distinguishes registration, approval, propagation, and an unavailable probe", async () => {
    const req = CAPABILITIES["ci.workflow_run"];
    const empty = { events: [], permissions: {} };
    const app = { events: ["workflow_run"], permissions: { actions: "read" } };
    expect(await readiness(req, empty, async () => undefined)).toEqual({ state: "unknown" });
    expect(await readiness(req, empty, async () => empty)).toEqual({ state: "operator", gap: { event: "workflow_run", permissions: { actions: "read" } } });
    expect(await readiness(req, empty, async () => app)).toEqual({ state: "installation_owner", gap: { permissions: { actions: "read" } } });
    expect(await readiness(req, { ...empty, permissions: { actions: "write" } }, async () => app)).toEqual({ state: "syncing", gap: { event: "workflow_run", permissions: {} } });
    expect(await readiness(req, app, async () => { throw Error("unneeded probe"); })).toEqual({ state: "ready" });
    expect((await readiness(CAPABILITIES.review, { ...empty, permissions: { pull_requests: "read" } }, async () => ({ ...empty, permissions: { pull_requests: "write" } }))).state).toBe("installation_owner");
  });
});
