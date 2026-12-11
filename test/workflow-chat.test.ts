import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { BrainStore, type InboxRow } from "../src/brain/store";
import { BudgetControl } from "../src/brain/budget-control";
import { WorkflowChat } from "../src/brain/workflow-chat";
import { scheduledTurns, type WorkflowWords } from "../src/brain/workflow-chat-view";

const repo = "sample/project";
const text = "Summarise the verified release changes.";
const create = {
  operation: "create",
  name: "Release notes",
  playbook: "releaseNotes",
  repository: repo,
  markdown: text,
  events: [],
  schedule: "0 9 * * 1-5",
  timeZone: "Asia/Shanghai",
  stopWhen: "after launch",
  tools: ["github_read"],
  language: "en",
} as const;
async function within(run: (test: ReturnType<typeof conversation>) => Promise<void>) {
  await runInDurableObject(env.BRAIN.getByName("sample:chat:" + crypto.randomUUID()), async (_instance, state) =>
    run(conversation(state)),
  );
}
function conversation(state: DurableObjectState) {
  const store = new BrainStore(state),
    place = store.scope().id;
  const target = JSON.stringify({ connector: "feishu", address: { app_id: "fixture-app", chat_id: place } });
  let generation = 1,
    gap = false,
    blocked = false,
    memberCalls = 0,
    inspectCalls = 0;
  const absent = new Set<number>();
  const open = (mode = "shadow") =>
    new WorkflowChat({ ...env, TEAM_WORKFLOWS: mode } as Env, state.storage, store, {
      verified: (e) => !absent.has(e.id),
      member: async () => {
        memberCalls++;
        return !blocked;
      },
      readReply: async (_question, words) => {
        if (["yes","ok","同意","就按这版"].includes(words)) return "allow";
        if (["no", "拒绝"].includes(words)) return "deny";
      },
      inspect: async (_env, src, d) => {
        inspectCalls++;
        return src.actor.entry.subject === "visitor"
          ? undefined
          : gap && d.events.length
            ? { guidance: "Subscribe to pull_request_review or request an hourly schedule and confirm its preview." }
            : {
                grant: {
                  kind: "personalOAuth",
                  connector: "github",
                  entry: src.actor.entry,
                  resource: "repo-7",
                  place: src.actor.place,
                  basisRevision: repo,
                  account: src.actor.entry.subject + "-account",
                  grant: "private-grant-ref",
                  generation: String(generation),
                },
                estimate: { turnsPerDay: 12, basis: "schedule and coalesced events" },
              };
      },
      send: (idem, _e, body) => {
        store.sql.exec(
          "INSERT INTO outbox(idem,target,text,next_at,created_at) VALUES(?,?,?,0,?)",
          idem,
          target,
          body,
          Date.now(),
        );
      },
      enqueue: (idem, src, body) => {
        store.sql.exec(
          "INSERT OR IGNORE INTO outbox(idem,target,text,next_at,created_at) VALUES(?,?,?,0,?)",
          idem,
          src.target,
          body,
          Date.now(),
        );
      },
    });
  function message(who: string, words: string, parent?: string) {
    const sid = crypto.randomUUID();
    store.sql.exec(
      "INSERT INTO inbox(source,source_id,kind,session_key,principal,text,data,reply_to,received_at) VALUES('feishu',?,'message','chat',?,?,?,?,?)",
      sid,
      JSON.stringify({ kind: "human", explicit: true, id: who }),
      words,
      JSON.stringify({
        message_id: sid,
        written_at: Date.now(),
        origin: { app_id: "fixture-app", tenant_key: "fixture-org" },
        ...(parent && { replies_to: parent, replied_directly: true }),
      }),
      target,
      Date.now(),
    );
    return store.rows<InboxRow>("SELECT * FROM inbox WHERE source_id=?", sid)[0];
  }
  async function tool(who: string, words: string, args: WorkflowWords, parent?: string) {
    return open().use(message(who, words, parent), crypto.randomUUID(), args);
  }
  async function show() {
    const row = store.rows("SELECT * FROM outbox ORDER BY id DESC LIMIT 1")[0];
    expect(await open().gate(row)).toBe(true);
    const subject = "feishu:message:" + crypto.randomUUID();
    store.sql.exec(
      "UPDATE outbox SET status='sent',receipt=?,sent_at=? WHERE id=?",
      JSON.stringify({ subject }),
      Date.now(),
      row.id,
    );
    return { subject, body: String(row.text) };
  }
  const ask = (who: string, words: string, parent?: string) => tool(who, words, { operation: "answer" }, parent);
  return {
    store,
    open,
    tool,
    show,
    ask,
    message,
    revoke: () => generation++,
    missing: (v: boolean) => (gap = v),
    block: () => (blocked = true),
    counts: () => ({ memberCalls, inspectCalls }),
    resetCounts: () => {
      memberCalls = 0;
      inspectCalls = 0;
    },
  };
}
const make = (language: "en" | "zh-CN"): WorkflowWords => ({ ...create, events: [], tools: ["github_read"], language });

describe("workflow chat", () => {
  for (const language of ["en", "zh-CN"] as const)
    it("previews, confirms, transfers and controls one workflow in " + language, () =>
      within(async (t) => {
        const zh = language === "zh-CN",
          alice = "original",
          bob = "incoming";
        expect(await t.tool(alice, zh ? "建一个发布说明工作流" : "Create release notes", make(language))).toMatchObject(
          { previewQueued: true },
        );
        const first = await t.show();
        for (const value of [
          text,
          repo,
          "Asia/Shanghai",
          "github_read",
          "read",
          "200000",
          "12",
          "after launch",
          alice + "-account",
        ])
          expect(first.body).toContain(value);
        expect(first.body).not.toContain("private-grant-ref");
        expect(await t.ask(bob, "ok", first.subject)).toHaveProperty("clarify");
        for (const conditional of ["ok if the checks pass", "如果通过就同意", '"yes"', "don't stop if approved"])
          expect(await t.ask(alice, conditional, first.subject)).toHaveProperty("clarify");
        expect(await t.ask(alice, zh ? "同意" : "yes", first.subject)).toMatchObject({ generation: 1, shadow: true });
        expect(await t.tool("visitor", "pause", { operation: "pause", name: create.name })).toHaveProperty("clarify");
        expect(
          await t.tool(alice, "edit", { operation: "edit", name: create.name, markdown: "Only Monday changes." }),
        ).toHaveProperty("previewQueued");
        const edit = await t.show();
        expect(await t.ask(alice, "ok", first.subject)).toHaveProperty("clarify");
        expect(await t.ask(alice, zh ? "就按这版" : "ok", edit.subject)).toMatchObject({ generation: 2 });
        expect(await t.tool(bob, "take over", { operation: "takeover", name: create.name })).toHaveProperty(
          "previewQueued",
        );
        const transfer = await t.show();
        expect(transfer.body).toContain(bob + "-account");
        expect(await t.ask(alice, "yes", transfer.subject)).toHaveProperty("clarify");
        expect(await t.ask(bob, "ok", transfer.subject)).toMatchObject({ generation: 3 });
        expect(await t.tool(bob, "pause", { operation: "pause", name: create.name })).toMatchObject({
          state: "paused",
        });
        expect(
          await t.tool(bob, "resume Mondays", { operation: "resume", name: create.name, schedule: "0 9 * * 1" }),
        ).toHaveProperty("previewQueued");
        const resume = await t.show();
        expect(resume.body).toContain("0 9 * * 1");
        expect(await t.ask(bob, "ok", resume.subject)).toMatchObject({ generation: 5 });
        expect(await t.tool(bob, "delete", { operation: "delete", name: create.name })).toMatchObject({
          state: "stopped",
        });
        expect(await t.tool(bob, "list", { operation: "list" })).toEqual({ workflows: [] });
        expect(t.store.rows("SELECT 1 FROM workflow_chat_previews")).toEqual([]);
      }),
    );

  it("preserves the original setter for a member’s edit and stops with both budgets exhausted", () =>
    within(async (t) => {
      await t.tool("author", "create", make("en"));
      expect(await t.ask("author", "yes", (await t.show()).subject)).toMatchObject({ generation: 1 });
      expect(
        await t.tool("member", "edit the notes", {
          operation: "edit",
          name: create.name,
          markdown: "Read the revised release.",
        }),
      ).toHaveProperty("previewQueued");
      const edited = await t.show();
      expect(edited.body).toContain("author-account");
      expect(await t.ask("member", "ok", edited.subject)).toHaveProperty("clarify");
      expect(await t.ask("author", "ok", edited.subject)).toMatchObject({ generation: 2 });
      const control = new BudgetControl(t.store, {
        env: { ...env, TEAM_WORKFLOWS: "shadow" } as Env,
        stands: () => true,
        watches: (e) => t.open().stopTargets(e),
        cancelTask: async () => false,
      });
      expect(await control.handle(t.message("visitor", "stop workflow " + create.name), 0)).toBe("clarify");
      const stop = t.message("author", "stop workflow " + create.name);
      expect(await control.handle(stop, 0)).toBe("stopped");
      expect(await control.handle(stop, 0)).toBe("stopped");
      expect(await t.open().stopTargets(stop)).toEqual([]);
    }));

  it("requires every part of an exact long preview to be delivered in order", () =>
    within(async (t) => {
      const markdown = "Release notes 🎶 ".repeat(900);
      expect(await t.tool("a", "preview", { ...make("en"), markdown })).toHaveProperty("previewQueued");
      const rows = t.store.rows("SELECT * FROM outbox ORDER BY id");
      expect(rows.length).toBeGreaterThan(1);
      expect(rows.map((r) => r.text).join("")).toContain(markdown);
      expect(await t.open().gate(rows.at(-1)!)).toHaveProperty("hold");
      for (const row of rows) {
        expect(await t.open().gate(row)).toBe(true);
        t.store.sql.exec(
          "UPDATE outbox SET status='sent',receipt=?,sent_at=? WHERE id=?",
          JSON.stringify({ subject: "feishu:message:part-" + row.id }),
          Date.now(),
          row.id,
        );
      }
      expect(await t.ask("a", "yes", "feishu:message:part-" + rows[0].id)).toHaveProperty("clarify");
      expect(await t.ask("a", "yes", "feishu:message:part-" + rows.at(-1)!.id)).toMatchObject({ generation: 1 });
    }));

  it("makes an event gap and a changed schedule separate decisions; checks the grant at delivery and confirmation", () =>
    within(async (t) => {
      t.missing(true);
      expect(
        await t.tool("a", "watch submitted reviews", { ...make("en"), events: ["watch.pr.review"] }),
      ).toHaveProperty("guidance");
      const guidance = t.store.rows("SELECT * FROM outbox");
      expect(guidance).toHaveLength(1);
      expect(guidance[0].text).toContain("pull_request_review");
      expect(await t.tool("a", "ok", { ...make("en"), schedule: "0 * * * *" })).toHaveProperty("clarify");
      t.store.sql.exec("UPDATE outbox SET status='sent',sent_at=? WHERE id=?", Date.now(), guidance[0].id);
      expect(await t.tool("a", "use hourly instead", { ...make("en"), schedule: "0 * * * *" })).toHaveProperty(
        "previewQueued",
      );
      const proposed = await t.show();
      t.revoke();
      expect(await t.ask("a", "yes", proposed.subject)).toHaveProperty("clarify");
      expect(await t.tool("a", "refresh", { ...make("en"), operation: "edit" })).toHaveProperty("previewQueued");
      const updated = await t.show();
      expect(await t.ask("a", "no", updated.subject)).toEqual({ declined: true });
      expect(await t.ask("a", "ok", updated.subject)).toHaveProperty("clarify");
    }));

  it("requires a unique adjacent preview for an ordinary unthreaded yes, and rechecks eligible stop targets", () =>
    within(async (t) => {
      await t.tool("a", "create", make("en"));
      await t.show();
      expect(await t.ask("a", "ok")).toMatchObject({ confirmed: true });
      const event = t.message("a", "stop release notes");
      const targets = await t.open().stopTargets(event);
      expect(targets.map((x) => x.label)).toEqual([create.name]);
      expect(await t.open().stopTargets(t.message("visitor", "stop release notes"))).toEqual([]);
      expect(await targets[0].stop(() => false)).toBe(false);
      expect(await targets[0].stop(() => true)).toBe(true);
      expect(await t.open().stopTargets(event)).toEqual([]);
    }));

  it("keeps ambiguous previews, changed resources and stale control replays from activating another workflow", () =>
    within(async (t) => {
      await t.tool("a", "create", make("en"));
      const first = await t.show();
      await t.tool("a", "create another", { ...make("en"), name: "Other notes" });
      await t.show();
      expect(await t.ask("a", "yes")).toHaveProperty("clarify");
      expect(await t.ask("a", "yes", first.subject)).toMatchObject({ generation: 1 });
      const event = t.message("a", "pause");
      const words = { operation: "pause" as const, name: create.name };
      expect(await t.open().use(event, "fixed-call", words)).toHaveProperty("state", "paused");
      await t.tool("a", "resume", { operation: "resume", name: create.name });
      const resume = await t.show();
      expect(await t.ask("a", "yes", resume.subject)).toMatchObject({ generation: 3 });
      expect(await t.open().use(event, "fixed-call", words)).toHaveProperty("state", "paused");
      const [active] = t.store.rows(
        "SELECT json_extract(value,'$.active.generation') AS generation,json_extract(value,'$.active.state') AS state FROM team_workflows WHERE kind='definition' AND json_type(value,'$.active')='object'",
      );
      expect(active).toMatchObject({ generation: 3, state: "active" });
      await t.tool("a", "edit", { operation: "edit", name: create.name, markdown: "Revised" });
      const [queued] = t.store.rows("SELECT * FROM outbox ORDER BY id DESC LIMIT 1");
      expect(
        await t
          .open()
          .gate({ ...queued, target: JSON.stringify({ connector: "feishu", address: { chat_id: "somewhere-else" } }) }),
      ).toBe(false);
      t.revoke();
      expect(await t.open().gate(queued)).toBe(false);
    }));

  it("deduplicates single-turn membership and inspection checks during preview while keeping confirm live-verified", () =>
    within(async (t) => {
      t.resetCounts();
      expect(await t.tool("a", "create", make("en"))).toMatchObject({ previewQueued: true });
      // Previously 8 sequential member checks and 4 inspectGithub calls; now 1 each within the preview turn.
      expect(t.counts()).toEqual({ memberCalls: 1, inspectCalls: 1 });

      const preview = await t.show();
      t.resetCounts();
      // Revocation between preview and confirm must still be caught by fresh live checks on confirm.
      t.revoke();
      expect(await t.ask("a", "yes", preview.subject)).toHaveProperty("clarify");
      expect(t.counts().memberCalls).toBeGreaterThanOrEqual(1);
      expect(t.counts().inspectCalls).toBeGreaterThanOrEqual(1);
    }));

  it("auto-queues a 1-turn recovery preview on recoverable breaking connector updates and falls back cleanly on removed tools", () =>
    within(async (t) => {
      const chat = t.open("dispatch");
      expect(await chat.use(t.message("a", "create"), "call-1", make("zh-CN"))).toMatchObject({ previewQueued: true });
      const firstPreview = await t.show();
      const activated = await chat.use(t.message("a", "同意", firstPreview.subject), "call-2", { operation: "answer" });
      expect(activated).toMatchObject({ confirmed: true, generation: 1 });

      const [job] = t.store.rows<{ id: string; generation: number; source: string; config: string }>(
        "SELECT id, generation, source, config FROM workflow_jobs LIMIT 1",
      );
      expect(job).toBeTruthy();

      // Pause the workflow as connector_updated (simulating a breaking revision/tier upgrade)
      await chat.use(t.message("a", "pause"), "call-pause", { operation: "pause", name: create.name });

      // 1. Recoverable breaking change (e.g. revision bump / tier escalation):
      //    handleConnectorBreaking directly queues a ready-to-confirm preview explaining the breaking change.
      const breakingHandler = (chat as unknown as {
        handleConnectorBreaking: (
          id: string,
          gen: number,
          src: unknown,
          draft: unknown,
          breaking: unknown[],
        ) => Promise<void>;
      }).handleConnectorBreaking.bind(chat);

      // 1a. Approving the 1-turn recovery preview with ONE "同意" reply resumes immediately (no "恢复工作流" turn!).
      await breakingHandler(job.id, 2, JSON.parse(job.source), JSON.parse(job.config), [
        {
          pin: { connector: "github", key: "github_read", revision: 1, digest: "old" },
          reason: "tier_escalated",
          authorizedTier: "read",
          liveTier: "lowWrite",
          liveRevision: 1,
        },
      ]);
      const recoveryPreview = await t.show();
      expect(recoveryPreview.body).toContain("风险等级提升");
      expect(recoveryPreview.body).toContain("直接回复本条消息「同意」即可一键恢复");
      const resumed = await chat.use(t.message("a", "同意", recoveryPreview.subject), "call-3", { operation: "answer" });
      expect(resumed).toMatchObject({ confirmed: true, generation: 3 });

      // 1b. Declining a 1-turn recovery preview keeps the workflow paused (generation unchanged).
      await chat.use(t.message("a", "pause-2"), "call-pause-2", { operation: "pause", name: create.name });
      await breakingHandler(job.id, 4, JSON.parse(job.source), JSON.parse(job.config), [
        {
          pin: { connector: "github", key: "github_read", revision: 1, digest: "old" },
          reason: "revision_changed",
          authorizedTier: "read",
          liveRevision: 2,
        },
      ]);
      const declinedPreview = await t.show();
      expect(declinedPreview.body).toContain("协议升级");
      const declined = await chat.use(t.message("a", "拒绝", declinedPreview.subject), "call-3-deny", { operation: "answer" });
      expect(declined).toMatchObject({ declined: true });
      const [pausedAfterDecline] = t.store.rows<{ state: string; gen: number }>(
        "SELECT json_extract(value,'$.active.state') AS state, json_extract(value,'$.active.generation') AS gen FROM team_workflows WHERE kind='definition' AND id=?",
        job.id,
      );
      expect(pausedAfterDecline).toEqual({ state: "paused", gen: 4 });

      // 2. Non-recoverable breaking change (tool_removed):
      //    falls back to a single concise pause notice naming the removed tool (no invalid preview queued).
      await breakingHandler(job.id, 5, JSON.parse(job.source), JSON.parse(job.config), [
        {
          pin: { connector: "github", key: "github_read", revision: 1, digest: "old" },
          reason: "tool_removed",
          authorizedTier: "read",
        },
      ]);
      const [notice] = t.store.rows<{ idem: string; text: string }>(
        "SELECT idem, text FROM outbox ORDER BY id DESC LIMIT 1",
      );
      expect(notice.idem).toMatch(/^workflow-notice:/);
      expect(notice.text).toContain("工具 github_read 已移除");
    }));

  it("keeps the flag-off workflow surface inert", () =>
    within(async (t) => {
      expect(await t.open("").use(t.message("a", "create"), "call", make("en"))).toHaveProperty("clarify");
      expect(
        t.store.rows("SELECT name FROM sqlite_master WHERE name LIKE 'workflow_chat_%' OR name='team_workflows'"),
      ).toEqual([]);
      expect(scheduledTurns("0 9 * * 1-5")).toBeCloseTo(5 / 7);
      expect(scheduledTurns("0 */2 * * *")).toBe(12);
      expect(scheduledTurns("every minute except sometimes")).toBeUndefined();
    }));
});
