import { describe, expect, it, vi } from "vitest";
import { shadow } from "../src/connector-shadow";
import { bindAuthority } from "../src/connector-authority";
import {
  observeOperation,
  operationContext,
  personalExecutor,
} from "../src/connectors/github-authority-shadow";
import { reviewSourcesVisible } from "../src/connectors/github-personal-review";
import { reviewDisclosure } from "../src/connectors/github-disclosure-shadow";
import { githubReminderAuthority } from "../src/connectors/github-reminder-authority";
import { githubReadinessPort, githubReadinessRows } from "../src/connectors/github-readiness";
import { githubRegistration } from "../src/connectors/github-declarations";
import type { OperationRequest } from "../src/connectors/github-operation";
import type { Frozen } from "../src/connectors/declarations";

const request: OperationRequest = {
  id: "proposal",
  repo: "acme/repo",
  repoId: 3,
  number: 2,
  op: { kind: "close", object: "issue", id: 2, state: "open" },
  origin: {
    brain: "tenant:chat:group",
    session: "session",
    person: "subject",
    app: "app",
    org: "org",
    basis: ["basis"],
    call: "call",
    run: "run",
    target: { connector: "feishu", address: { app_id: "app", chat_id: "group" } },
  },
};
const alice = { ...operationContext(request), person: "linked-person" };
const bob = { ...alice, entry: { ...alice.entry, realm: JSON.stringify(["another-app", "org"]) } };
const grant = { grant: "original-grant", generation: 1, account: 17, mark: "mark" };
const held = personalExecutor(alice, grant);
const source = (path: string) => ({
  connector: "github",
  args: JSON.stringify({ repo: request.repo, what: "api", path }),
});

describe("host-owned connector observations", () => {
  it("compares the exact frozen winning route and keeps a failing log sink outside the native claim", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    const proposal = { ...request, personal: grant };
    try {
      observeOperation(proposal, undefined, "wait");
      observeOperation(proposal, { via: "feishu", account: grant.account, event: "card:event" }, "allow");
      expect(log).not.toHaveBeenCalled();
      observeOperation(proposal, { via: "feishu", account: grant.account + 1, event: "card:event" }, "allow");
      expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
        live: "allow",
        shadow: "wait",
        waits: ["effect", "tool"],
      });
      log.mockImplementation(() => {
        throw Error("log sink unavailable");
      });
      await expect(shadow(() => observeOperation(proposal, undefined, "allow"))).resolves.toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });

  it("linking entries changes attribution only, and unlinking cannot hand frozen work to the survivor", async () => {
    let now: Frozen | null = held;
    const first = bindAuthority(alice, "github", "account", { executor: () => now });
    const second = bindAuthority(bob, "github", "account", { executor: () => null });
    expect(await first.resolve(bob, "account", ["personalOAuth"])).toBeNull();
    expect(await second.resolve(bob, "account", ["personalOAuth"])).toBeNull();
    expect(await second.stands(bob, held)).toBe(false);
    expect(await first.stands({ ...alice, person: null }, held)).toBe(true);
    now = null;
    expect(await first.stands(alice, held)).toBe(false);
    now = personalExecutor(bob, { ...grant, grant: "other-grant" });
    expect(await first.resolve(alice, "account", ["personalOAuth"])).toBeNull();
    expect(await first.stands(bob, held)).toBe(false);
  });

  it("pins tenant, agent, entry, place, call, definition and the owner's current grant generation", async () => {
    let now = held;
    const original = structuredClone(alice);
    const ports = bindAuthority(original, "github", "account", { executor: () => now });
    const fromOwner = (await ports.resolve(alice, "account", ["personalOAuth"]))!;
    original.entry.subject = "changed";
    fromOwner.entry.subject = "forged";
    expect(await ports.stands(alice, fromOwner)).toBe(false);
    expect(await ports.stands(alice, held)).toBe(true);
    for (const key of ["tenant", "agent", "place", "resource", "definitionDigest", "event", "trace"]) {
      expect(await ports.stands({ ...alice, [key]: "different" }, held)).toBe(false);
    }
    for (const key of ["issuer", "realm", "subject"]) {
      expect(await ports.stands({ ...alice, entry: { ...alice.entry, [key]: "different" } }, held)).toBe(
        false,
      );
    }
    expect(await ports.resolve(alice, "wrong", ["personalOAuth"])).toBeNull();
    expect(await ports.resolve(alice, "account", ["installation"])).toBeNull();
    now = personalExecutor(alice, { ...grant, generation: 2 });
    expect(await ports.stands(alice, held)).toBe(false);
  });

  it("preserves the single owner-selected reminder identity and its exact link or grant", async () => {
    const base = {
      repo: request.repo,
      repo_id: 3,
      setter: "subject",
      place: "group",
      actions: ["read"] as ["read"],
    };
    for (const [basis, expected] of [
      [{ kind: "anonymous" }, "anonymous"],
      [{ kind: "chat-bound", under: "link:1", installation: "6" }, "installation"],
      [{ kind: "personal", generation: 1, account: 17, mark: "mark" }, "personalOAuth"],
    ] as const) {
      let revoked = false;
      const { ctx, ports } = await githubReminderAuthority(
        { tenant: "tenant", kind: "chat", id: "group" },
        { app_id: "app", tenant_key: "org" },
        "subject",
        "group",
        "run",
        base.repo_id,
        () => (revoked ? null : { ...base, basis }),
      );
      const chosen = await ports.resolve(ctx, "account", [expected]);
      expect(chosen?.kind).toBe(expected);
      expect(await ports.stands(ctx, chosen!)).toBe(true);
      expect(await ports.stands(ctx, { ...chosen!, basisRevision: "other-run" })).toBe(false);
      expect(await ports.resolve(ctx, "account", ["localLogin"])).toBeNull();
      revoked = true;
      expect(await ports.stands(ctx, chosen!)).toBe(false);
    }
  });

  it("checks each source independently and keeps guard-only rows private", async () => {
    const guard = { connector: "github", condition: "repo-access", generation: 3 };
    const read = { ...guard, ...source("/repos/acme/repo/pulls/2/files"), tool: "github_api", identity: "github:42" };
    const discovery = { ...guard, condition: "github|discovery|place|repo-access" };
    for (const [rows, expected] of [
      [[read], true],
      [[guard, read], false],
      [[read, guard], false],
      [[{ ...read, connector: "doubao" }], false],
      [[discovery], false],
      [[read, discovery], false],
      [[read, { ...guard, generation: 4 }], false],
      [[read, { ...guard, connector: "feishu" }], false],
      [[read, { ...guard, tool: "github_api" }], false],
    ] as const) {
      const stored = [...rows];
      expect(reviewSourcesVisible(request.repo, stored)).toBe(expected);
      const view = await reviewDisclosure(request, stored);
      expect(await view.ports.mayDisclose(view.ctx, view.proofs, view.destination)).toBe(expected);
    }
  });

  it("uses every stored source, its revision and its exact PR audience regardless of person links", async () => {
    const open = source("/repos/acme/repo/pulls/2/files"),
      closed = source("/repos/acme/repo/environments");
    const view = await reviewDisclosure(request, [open, closed]);
    expect(await view.ports.mayDisclose(view.ctx, view.proofs, view.destination)).toBe(false);
    expect(await view.ports.mayDisclose(view.ctx, [view.proofs[0]], view.destination)).toBe(false);
    expect(await view.ports.mayDisclose(view.ctx, [view.proofs[0], view.proofs[0]], view.destination)).toBe(
      false,
    );
    const clear = await reviewDisclosure(request, [open]);
    expect(
      await clear.ports.mayDisclose(
        { ...clear.ctx, person: "linked-person" },
        clear.proofs,
        clear.destination,
      ),
    ).toBe(true);
    for (const changed of [
      { revision: "new" },
      { resource: "other" },
      { source: "unknown" },
      { audiences: [clear.destination, "other"] },
    ]) {
      expect(
        await clear.ports.mayDisclose(clear.ctx, [{ ...clear.proofs[0], ...changed }], clear.destination),
      ).toBe(false);
    }
    expect(await clear.ports.mayDisclose(bob, clear.proofs, clear.destination)).toBe(false);
    const empty = await reviewDisclosure(request, []);
    expect(await empty.ports.mayDisclose(empty.ctx, [], "other")).toBe(false);
    const unverified = await reviewDisclosure(
      { ...request, origin: { ...request.origin, run: undefined } },
      [],
    );
    expect(await unverified.ports.mayDisclose(unverified.ctx, [], unverified.destination)).toBe(false);
  });

  it("projects only the verified readiness row and the repair link this viewer may use", async () => {
    const action = githubRegistration.bundle.declarations.find(
      (d) => d.kind === "trigger" && d.key === "watch.issue",
    )!;
    const seen = {
      installed: {
        state: "ok" as const,
        events: [],
        permissions: { administration: "write" },
        html_url: "https://github.com/settings/installations/2",
      },
      app: {
        events: ["issues"],
        permissions: { issues: "read" },
        settings: "https://github.com/settings/apps/example",
      },
      private: false,
      hook: { linked: false, ping: null },
      operator: false,
      owner: false,
      at: 123,
    };
    for (const owner of [false, true]) {
      const evidence = { ...seen, owner };
      const port = await githubReadinessPort(alice, action.key, evidence);
      const native = (await githubReadinessRows(evidence)).find((r) => r.action === action.key)!;
      const view = await port.readiness(alice, "account", action.needs);
      expect(native).toMatchObject(view);
      expect(view.fixLink).toBe(owner ? seen.installed.html_url : null);
      expect(await port.readiness(bob, "account", action.needs)).toMatchObject({
        state: "unknown",
        fixLink: null,
      });
      expect(await port.readiness(alice, "account", ["different"])).toMatchObject({
        state: "unknown",
        fixLink: null,
      });
    }
  });
});
