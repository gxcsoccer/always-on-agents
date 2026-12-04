import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { BrainStore } from "../src/brain/store";
import { CONFIRM_FOR_MS, answered, ask, confirm, delivered, noticeIdem, noticeText, pause, pendings, stranded, undeliverable } from "../src/brain/reminder-confirm";

/** A reminder's notice and its confirmation (RFC #257 §24.5.4), on a real Brain's storage. */
let scopes = 0;
const on = <T>(use: (store: BrainStore) => Promise<T> | T) => runInDurableObject(env.BRAIN.getByName(`acme:user:confirm-${++scopes}`), (_i: unknown, state: DurableObjectState) => use(new BrainStore(state)));
const PLACE = JSON.stringify({ connector: "feishu", address: { app_id: "cli_x", chat_id: "oc_x" } });
const ITEM = { repo: "acme/core", repo_id: 7, basis: { kind: "anonymous" as const }, setter: "ou_a", place: PLACE, actions: ["read"] as ["read"] };
const MARK = { subject: "feishu:message:om_yes", revision: 1, holder: "ou_a" };

function reminder(store: BrainStore, every: number | null, status: string): void {
  store.sql.exec("INSERT INTO timers (id, due_at, every_s, session_key, note, status, created_at, delegation) VALUES ('tmr_1', 0, ?, 'k', 'n', ?, 0, ?)", every, status, JSON.stringify({ connector: "feishu", person: "ou_a", origin: {}, place: PLACE, repos: [], tools: [], actions: ["read", "say"], made_from: [], grants: [], created_at: 1 }));
  store.sql.exec("INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, 1, 0, 'ou_a')", MARK.subject);
}

describe("a reminder's notice and its confirmation", () => {
  it.each([
    ["set before its items were kept", "新规则上线前设的", "one-time confirmation"],
    ["name moved", "这个名字现在指向另一个仓库", "points to a different repository"],
    ["another account", "现在连接的 GitHub 账号和设置提醒时不同", "GitHub account has changed"],
    ["unrecognised internal reason", "读取权限需要重新确认", "Access to this repository needs to be confirmed"],
  ])("renders the scheduled notice in either language for %s", async (why, chinese, english) => {
    await on((store) => {
      reminder(store, 86_400, "active");
      const item = { ...ITEM, repo_id: 13579, basis: { kind: "personal" as const, account: 24680, login: "octo-reader", generation: 1, mark: "grant" } };
      const pending = ask(store, { timer: "tmr_1", made: 1, setter: ITEM.setter, session_id: "s1", place: PLACE, item, firing: "f1", why });
      for (const [note, schedule, reason] of [
        ["内部说明 github_read secret/repo", "每日提醒（北京时间 10:00）", chinese],
        ["internal note github_read secret/repo", "daily reminder (02:00 UTC)", english],
      ]) {
        store.sql.exec("UPDATE timers SET note = ?, due_at = ? WHERE id = ?", note, Date.UTC(2026, 11, 4, 2), pending.timer);
        const text = noticeText(store, pending, item);
        expect(text).toContain(schedule);
        expect(text).toContain(reason);
        expect(text).toContain("acme/core");
        expect(text).toContain("@octo-reader");
        expect(text).not.toContain(why);
        expect(text).not.toMatch(/github_read|secret\/repo|内部说明|internal note|24680/);
        expect(text.includes("13579")).toBe(why === "name moved");
      }
    });
  });

  it("counts its seven days from when it was delivered, not from when it was asked", async () => {
    await on((store) => {
      reminder(store, 86_400, "active");
      const asked = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: ITEM, firing: "f1" });
      // Asked long ago, delivered only just before its seven days would have run out counted from the asking.
      store.sql.exec("UPDATE meta SET value = json_set(value, '$.at', ?) WHERE key LIKE 'reminder_confirm:%'", Date.now() - CONFIRM_FOR_MS + 1000);
      delivered(store, noticeIdem(asked.id), "feishu:message:om_notice", Date.now() - 500);
      const found = answered(store, "ou_a", "s1", PLACE, { repliesTo: "feishu:message:om_notice" }, Date.now() + 2000);
      expect(found).toMatchObject({ id: asked.id });
      expect(confirm(store, asked.id, MARK, Date.now() + 2000)).toMatchObject({ ok: true });
    });
  });

  it("is out of date seven days after it was delivered", async () => {
    await on((store) => {
      reminder(store, 86_400, "active");
      const asked = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: ITEM, firing: "f1" });
      delivered(store, noticeIdem(asked.id), "feishu:message:om_notice", Date.now() - CONFIRM_FOR_MS - 1);
      expect(answered(store, "ou_a", "s1", PLACE, { repliesTo: "feishu:message:om_notice" })).toBe("none");
      expect(confirm(store, asked.id, MARK)).toEqual({ ok: false, why: "late" });
    });
  });

  it("not delivered yet: nothing confirms it, however it is answered", async () => {
    await on((store) => {
      reminder(store, 86_400, "active");
      const asked = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: ITEM, firing: "f1" });
      expect(answered(store, "ou_a", "s1", PLACE, { at: Date.now() })).toBe("none");
      expect(confirm(store, asked.id, MARK)).toEqual({ ok: false, why: "late" });
      expect(pendings(store)[0].state).toBe("asked");
    });
  });

  it("never makes up for a repeating reminder that ended, only for one that fired once", async () => {
    for (const [every, redo] of [[60, false], [null, true]] as const) {
      await on((store) => {
        reminder(store, every, "done");
        store.sql.exec("INSERT INTO inbox (source, source_id, kind, session_key, principal, text, data, status, received_at) VALUES ('timer', 'f1', 'timer', 'k', ?, 'n', '{}', 'done', 0)", JSON.stringify({ kind: "timer", id: "tmr_1" }));
        const asked = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: ITEM, firing: "f1" });
        delivered(store, noticeIdem(asked.id), "feishu:message:om_notice", Date.now());
        expect(confirm(store, asked.id, MARK)).toEqual({ ok: true, redo });
        expect(store.rows("SELECT 1 FROM inbox WHERE source_id LIKE '%:redo:%'")).toHaveLength(redo ? 1 : 0);
      });
    }
  });

  it("ends a reminder that fired once as not verified where any of its notices, of any item, may have arrived", async () => {
    await on((store) => {
      reminder(store, null, "done");
      const B = { ...ITEM, repo: "acme/vault", repo_id: 8 };
      pause(store, "tmr_1", ITEM.repo, "moved");
      pause(store, "tmr_1", B.repo, "moved");
      // The first item: three notices, each never delivered (none perhaps arrived).
      for (let i = 0; i < 3; i++) {
        const asked = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: ITEM, firing: "f1" });
        undeliverable(store, noticeIdem(asked.id), "dead");
      }
      // The second: one, sent perhaps and never heard of.
      const other = ask(store, { timer: "tmr_1", made: 1, setter: "ou_a", session_id: "s1", place: PLACE, item: B, firing: "f1" });
      undeliverable(store, noticeIdem(other.id), "unverified");
      const { ends } = stranded(store, Date.now() + 3 * 86_400_000);
      expect(ends).toEqual([expect.objectContaining({ timer: "tmr_1", unverified: true })]);
    });
  });
});
