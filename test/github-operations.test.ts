import { assertConnectorParity } from "./assert-connector-parity";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readOperation } from "../src/connectors/github-high-dispatch";
import { OperationRunner } from "../src/brain/github-operation-runner";
import { operationReadback, type WriteTicket } from "../src/connectors/github-approved-write";
import * as apps from "../src/connectors/github-app";
import * as questions from "../src/connectors/github-ci-approval";
import * as places from "../src/connectors/github-propose-operation";
import { bindOperationPorts, type OperationProofs } from "../src/brain/durable-operations";
import type { StoredOperation } from "../src/brain/github-operation-journal";
import type { Ctx } from "../src/connectors/declarations";
import { GitHubOperations } from "../src/brain/github-operations";
import { OperationChat } from "../src/brain/github-operation-chat";
import { BrainStore } from "../src/brain/store";
import { GithubGrant, grantName } from "../src/connectors/github-grant";
import {
  DAY,
  operationQuestion,
  REASK,
  REASK_AFTER,
  validOperation,
  verifyOperationDiscussion,
  type OperationRequest,
} from "../src/connectors/github-operation";
import { approvalCard, receiveFeishu } from "../src/connectors/feishu";
import { say } from "./helpers";

afterEach(() => vi.unstubAllGlobals());
const repo = "acme/demo";
const app = { tenant: "op", app_id: "cli_1", bot_open_id: "ou_bot" } as any;
async function fixture(): Promise<OperationRequest> {
  const who = { tenant: "op", chat_app_id: "cli_1", tenant_key: "org", open_id: "ou_1" };
  return {
    id: "gh-op:" + crypto.randomUUID().replaceAll("-", "").repeat(2),
    repo,
    repoId: 55,
    number: 7,
    op: { kind: "close", object: "issue", id: 70, state: "open" },
    origin: {
      brain: "op:chat:oc_1",
      target: { connector: "feishu", address: { app_id: "cli_1", chat_id: "oc_1" } },
      basis: ["feishu:message:om_1"],
      call: "call",
      session: "chat",
      person: "ou_1",
      org: "org",
      app: "cli_1",
    },
    personal: { grant: await grantName(who), generation: 1, mark: "mark", account: 10 },
  };
}
const actor = { brain: "op:chat:oc_1", session: "chat", person: "ou_1", app: "cli_1", org: "org" };
function model() {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (String(url) !== "https://model.test/responses") throw new Error(String(url));
    const body = JSON.parse(String(init.body));
    const words = JSON.parse(body.input[0].content).reply;
    return Response.json({
      status: "completed",
      output: [
        say(
          JSON.stringify({
            decision: words === "ok" ? "approve" : words === "stop" ? "veto" : "uncertain",
          }),
        ),
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    });
  });
}

assertConnectorParity();

describe("one decision for a frozen GitHub operation", () => {
  for (const mode of [
    "duplicate",
    "veto before claim",
    "veto during recheck",
    "expiry",
    "grant changed",
    "wrong person",
    "changed proposal",
    "two channels",
    "review route",
    "conditional words",
    "concurrent claims",
  ]) {
    it(mode, async () => {
      const r = await fixture(),
        input = { id: r.id, ...actor };
      let canWrite = true;
      const e: any = {
        ...env,
        BRAIN: { getByName: () => ({ githubBasisStands: async () => true }) },
        GITHUB_GRANTS: {
          getByName: () => ({ sees: async () => ({ ...r.personal, push: canWrite }) }),
        },
        OPENAI_BASE_URL: "https://model.test",
        OPENAI_API_KEY: "x",
        BRAIN_MODEL: "unit",
      };
      model();
      await runInDurableObject((env as any).BRAIN.getByName("op:repo:" + repo), async (_, ctx) => {
        const db = new BrainStore(ctx),
          ops = new GitHubOperations(db, e);
        if (mode === "review route") {
          expect(
            await ops.open({
              ...r,
              installation: "12",
              op: { kind: "review", id: 70, head: "a".repeat(40), verdict: "APPROVE", body: "ok" },
            }),
          ).toBe(false);
          return;
        }
        expect(await ops.open(r)).toBe(true);
        if (mode === "changed proposal") {
          expect(await ops.open({ ...r, number: 8 })).toBe(false);
          expect(JSON.parse(ops.row(r.id).proposal).number).toBe(7);
          return;
        }
        if (mode === "wrong person" || mode === "conditional words") {
          const result = await ops.chat({
            ...input,
            event: "e",
            person: mode === "wrong person" ? "ou_2" : input.person,
            words: "if checks pass",
          });
          expect(result).toBe(mode === "wrong person" ? "ineligible" : "uncertain");
          expect(ops.row(r.id).phase).toBe("pending");
          return;
        }
        if (mode === "two channels") {
          // A repository approval already won while this human was opening the Feishu card.
          const winner = { via: "github", account: 12, reply: { id: 123 } };
          db.sql.exec(
            "UPDATE github_operations SET phase='approved',winner=? WHERE id=?",
            JSON.stringify(winner),
            r.id,
          );
          expect(await ops.chat({ ...input, event: "press", button: "approve" })).toBe("approved");
          expect(JSON.parse(ops.row(r.id).winner!)).toEqual(winner);
          return;
        }
        const results = await Promise.all([
          ops.chat({ ...input, event: "press", button: "approve" }),
          ops.chat({ ...input, event: "message", words: "ok" }),
        ]);
        expect(results).toEqual(["approved", "approved"]);
        const winner = ops.row(r.id).winner;
        expect(await ops.chat({ ...input, event: "press", button: "approve" })).toBe("approved");
        expect(ops.row(r.id).winner).toBe(winner);
        if (mode === "veto before claim")
          expect(await ops.chat({ ...input, event: "stop", words: "stop" })).toBe("refused");
        if (mode === "expiry")
          db.sql.exec("UPDATE github_operations SET expires=? WHERE id=?", Date.now() - 1, r.id);
        if (mode === "grant changed") canWrite = false;
        const fresh = async () => {
          if (mode === "veto during recheck")
            await ops.chat({ ...input, event: "deny", button: "deny" });
          return { ok: "single send ticket" };
        };
        const sent = await Promise.all([ops.claim(r.id, fresh), ops.claim(r.id, fresh)]);
        expect(sent.filter((x) => "ok" in x).length).toBe(
          ["duplicate", "concurrent claims"].includes(mode) ? 1 : 0,
        );
        if (mode === "duplicate")
          expect(await ops.chat({ ...input, event: "late", button: "deny" })).toBe("late");
      });
    });
  }

  it("the signed card sends only the physical message and normalized operator to its original Brain", async () => {
    const r = await fixture(),
      seen: any[] = [];
    const ask = {
      id: r.id,
      kind: "github",
      detail: operationQuestion(r, "feishu"),
      code: "AAAA",
      title: "GitHub",
      can_approve: true,
    } as const;
    const card: any = approvalCard(ask, "chat");
    const btn = card.elements.find((x: any) => x.tag === "action").actions[0].value;
    const e: any = {
      BRAIN: {
        getByName: (brain: string) => ({
          githubChatInput: async (v: any) => {
            seen.push({ brain, ...v });
            return "approved";
          },
        }),
      },
    };
    const body = {
      header: { event_type: "card.action.trigger", event_id: "e", tenant_key: "org" },
      event: {
        operator: { open_id: "ou_1", tenant_key: "org" },
        action: { value: btn },
        context: { open_chat_id: "oc_1", open_message_id: "om_card" },
      },
    };
    expect(((await receiveFeishu(e, app, body)) as any).toast.content).toBe("已记录同意");
    expect(seen[0]).toMatchObject({
      brain: "op:chat:oc_1",
      person: "ou_1",
      id: r.id,
      parent: "feishu:message:om_card",
      button: "approve",
    });
    await receiveFeishu(e, app, {
      ...body,
      event: { ...body.event, operator: { open_id: "ou_1", tenant_key: "other" } },
    });
    expect(seen.length).toBe(1);
  });

  it("formats Feishu approval text in plain human language without internal IDs or hashes while preserving GitHub comment format", async () => {
    const base = await fixture();
    const r = {
      ...base,
      title: "修复群聊上下文丢失",
      personal: { ...base.personal!, login: "alice" },
    };
    const feishu = operationQuestion(r, "feishu");
    expect(feishu).toContain(`acme/demo #${base.number} · 修复群聊上下文丢失`);
    expect(feishu).toContain("操作：关闭 Issue");
    expect(feishu).toContain("执行账号：@alice");
    expect(feishu).not.toContain("gh-op:");
    expect(feishu).not.toContain("ID 70");
    expect(feishu).not.toContain("open → closed");
    expect(feishu).not.toContain(String(base.personal!.account));
    // GitHub PR comment format remains unchanged for cryptographic verification.
    const gh = operationQuestion(r, "github");
    expect(gh).toContain("关闭 issue · ID 70 · open → closed");
    expect(gh).toContain("请求 " + r.id);
    // Without login, Feishu falls back cleanly without exposing numeric GitHub account IDs.
    const noLogin = operationQuestion(base, "feishu");
    expect(noLogin).toContain("执行账号：你的 GitHub 个人账号");
    expect(noLogin).not.toContain(String(base.personal!.account));
    // Malformed GitHub logins are rejected by validOperation and never rendered verbatim on Feishu cards.
    for (const bad of ["-leading", "trailing-", "double--dash", "@inject", "line\nbreak", "a".repeat(40)]) {
      const malformed = { ...base, personal: { ...base.personal!, login: bad } };
      expect(validOperation(malformed)).toBe(false);
      expect(operationQuestion(malformed, "feishu")).toContain("执行账号：你的 GitHub 个人账号");
      expect(operationQuestion(malformed, "feishu")).not.toContain(bad);
    }
    expect(validOperation(r)).toBe(true);
    // Merge and review Feishu formatting uses concise branch / short SHA details.
    const mergeText = operationQuestion(
      {
        ...r,
        op: {
          kind: "merge",
          id: 202,
          head: "a".repeat(40),
          headRef: "feat/ux",
          headRepo: 33,
          base: "b".repeat(40),
          baseRef: "main",
          method: "squash",
        },
      },
      "feishu",
    );
    expect(mergeText).toContain("操作：合并 PR（Squash）");
    expect(mergeText).toContain("分支：feat/ux (aaaaaaa) → main (bbbbbbb)");
    expect(mergeText).not.toContain("repo ID");
    expect(mergeText).not.toContain("gh-op:");
  });

  it("five minutes after delivery, restart uses one fallback in the original chat with the original deadline", async () => {
    const r = await fixture(),
      now = Date.now(),
      expires = now + DAY;
    await runInDurableObject((env as any).BRAIN.getByName(r.origin.brain), async (_, ctx) => {
      const db = new BrainStore(ctx);
      const e: any = {
        ...env,
        BRAIN: { getByName: () => ({ githubOperationPhase: async () => "pending" }) },
      };
      let chat = new OperationChat(db, e);
      expect(chat.register(r, expires)).toBe(true);
      expect(chat.nextWakeAt()).toBeNull();
      db.sql.exec("UPDATE outbox SET status='sent',sent_at=? WHERE idem=?", now, r.id);
      expect(chat.nextWakeAt()).toBe(now + REASK_AFTER);
      await chat.due(now + REASK_AFTER - 1);
      chat = new OperationChat(db, e);
      await chat.due(now + REASK_AFTER);
      await chat.due(now + REASK_AFTER * 2);
      expect(db.rows("SELECT text,target FROM outbox WHERE idem=?", r.id + ":again")).toEqual([
        { text: REASK, target: JSON.stringify(r.origin.target) },
      ]);
      expect(
        db.rows("SELECT expires FROM github_operation_chats WHERE id=?", r.id)[0].expires,
      ).toBe(expires);
    });
  });
});

describe("GitHub approval evidence against the frozen question", () => {
  it.each([
    "signed",
    "missing creation",
    "REST unavailable",
    "edit history unavailable",
    "edited question",
    "edited reply",
    "writer changed their mind",
    "missed refusal",
    "linked member veto",
    "other account",
  ])("%s", async (mode) => {
    const r = { ...(await fixture()), installation: "123" };
    const url = "https://api.github.com/repos/" + repo + "/issues/7";
    const make = (id: number, body: string, bot = false, account = 20) => ({
      id,
      node_id: "node" + id,
      body,
      user: { id: account, login: bot ? "the-app[bot]" : "writer", type: bot ? "Bot" : "User" },
      issue_url: url,
      ...(bot ? { performed_via_github_app: { id: 44 } } : {}),
    });
    const q = make(1, operationQuestion(r, "github"), true, 30),
      reply = make(2, "ok");
    const tail =
      mode === "writer changed their mind"
        ? [make(3, "maybe")]
        : mode === "missed refusal"
          ? [make(3, "stop")]
          : mode === "linked member veto"
            ? [make(3, "stop", false, 25)]
            : [];
    const comment = (c: any) => ({
      id: c.id,
      node: c.node_id,
      body: c.body,
      account: c.user.id,
      login: c.user.login,
      bot: c.user.type !== "User",
      url,
      ...(c.performed_via_github_app ? { appId: "44" } : {}),
    });
    const e: any = {
      ...env,
      GITHUB_APP_ID: "44",
      OPENAI_BASE_URL: "https://model.test",
      OPENAI_API_KEY: "x",
      BRAIN_MODEL: "unit",
      REGISTRY: {
        getByName: () => ({
          resolveIdentity: async (_tenant: string, _source: string, account: string) =>
            account === "25" ? "linked" : null,
        }),
      },
    };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const u = new URL(String(input)),
        body = init?.body ? JSON.parse(String(init.body)) : null;
      if (u.hostname === "model.test") {
        const words = JSON.parse(body.input[0].content).reply;
        return Response.json({
          status: "completed",
          output: [
            say(
              JSON.stringify({
                decision: words === "ok" ? "approve" : words === "stop" ? "veto" : "uncertain",
              }),
            ),
          ],
        });
      }
      if (u.pathname.endsWith("/comments/1") && mode === "REST unavailable") return new Response(null,{status:503});
      if (u.pathname === "/graphql") {
        if (mode === "edit history unavailable") return Response.json({errors:[{message:"temporarily unavailable"}]});
        const id = body.variables.id;
        const edited =
          (mode === "edited question" && id === "node1") ||
          (mode === "edited reply" && id === "node2");
        return Response.json({
          data: {
            node: { id, lastEditedAt: edited ? "2026-01-01" : null, includesCreatedEdit: edited },
          },
        });
      }
      if (u.pathname.endsWith("/permission"))
        return Response.json({
          user: { id: mode === "other account" ? 99 : 20 },
          permission: "write",
        });
      if (u.pathname.endsWith("/comments")) return Response.json([q, reply, ...tail]);
      if (u.pathname.endsWith("/1")) return Response.json(q);
      if (u.pathname.endsWith("/2")) return Response.json(reply);
      throw new Error(u.pathname);
    });
    const result = await verifyOperationDiscussion(
      e,
      "scoped",
      r,
      comment(q),
      mode === "missing creation" ? [] : [comment(reply)],
    );
    if (mode === "REST unavailable" || mode === "edit history unavailable") expect(result.state).toBe("unknown");
    else if (mode === "edited question") expect(result.state).toBe("invalid");
    else if (mode === "missed refusal" || mode === "linked member veto")
      expect(result.state).toBe("veto");
    else {
      expect(result.state).toBe("clear");
      expect(result.approvals?.length).toBe(mode === "signed" ? 1 : 0);
    }
  });
});

describe("verified Feishu words and the original card receipt", () => {
  it("routes a direct reply through the originating chat and the repository decision, preserving the verified speaker", async () => {
    const r = await fixture();
    const unique = r.id.slice(6, 20);
    r.origin.brain = "op:chat:oc_" + unique;
    r.origin.target.address.chat_id = "oc_" + unique;
    const dbStub = (env as any).BRAIN.getByName(r.origin.brain);
    await runInDurableObject(dbStub, async (_, ctx) => {
      const db = new BrainStore(ctx);
      const received: any[] = [];
      const worker: any = {
        ...env,
        BRAIN: {
          getByName: (name: string) =>
            name === r.origin.brain
              ? { githubChatInput: (v: any) => chat.input(v) }
              : {
                  githubOperationDecision: async (v: any) => {
                    received.push(v);
                    return "approved";
                  },
                },
        },
      };
      const chat = new OperationChat(db, worker);
      expect(chat.register(r, Date.now() + DAY)).toBe(true);
      const at = Date.now() - 1000;
      db.sql.exec(
        "UPDATE outbox SET status='sent',sent_at=?,receipt=? WHERE idem=?",
        at,
        JSON.stringify({ subject: "feishu:message:om_card", holder: "" }),
        r.id,
      );
      const msg = {
        schema: "2.0",
        header: { event_type: "im.message.receive_v1", tenant_key: "org" },
        event: {
          sender: { sender_type: "user", tenant_key: "org", sender_id: { open_id: "ou_1" } },
          message: {
            message_id: "om_reply",
            chat_id: "oc_" + unique,
            chat_type: "group",
            message_type: "text",
            content: JSON.stringify({ text: "ok" }),
            parent_id: "om_card",
            create_time: String(Date.now()),
          },
        },
      };
      expect(await receiveFeishu(worker, app, msg)).toMatchObject({
        accepted: true,
        decision: "approved",
      });
      expect(received[0]).toMatchObject({
        id: r.id,
        brain: r.origin.brain,
        session: r.origin.session,
        event: "om_reply",
        person: r.origin.person,
        app: r.origin.app,
        org: r.origin.org,
        words: "ok",
      });
      const evidence = db.rows(
        "SELECT digest FROM github_operation_words WHERE request=? AND event=?",
        r.id,
        "om_reply",
      );
      expect(evidence[0].digest).toMatch(/^[a-f0-9]{64}$/);
      const answer = {
        id: r.id,
        chat: "oc_" + unique,
        app: r.origin.app,
        org: r.origin.org,
        person: r.origin.person,
        button: "approve" as const,
        event: "card:replay",
        parent: "feishu:message:other_card",
      };
      expect(await chat.input(answer)).toBe("ineligible");
      expect(
        await chat.input({ ...answer, parent: "feishu:message:om_card", person: "ou_other" }),
      ).toBe("ineligible");
      expect(received.length).toBe(1);
    });
  });
});

describe("durable text input before the Feishu acknowledgement", () => {
  for (const mode of ["slow interpretation", "claim during veto"]) {
    it(mode, async () => {
      const r = await fixture(),
        id = r.id.slice(6, 24),
        chatId = "oc_" + id;
      r.origin.brain = "op:chat:" + chatId;
      r.origin.target.address.chat_id = chatId;
      const repoStub = (env as any).BRAIN.getByName("op:repo:" + r.repo),
        chatStub = (env as any).BRAIN.getByName(r.origin.brain);
      let started = 0,
        finish!: () => void,
        began!: () => void;
      const working = new Promise<void>((resolve) => (began = resolve)),
        paused = new Promise<void>((resolve) => (finish = resolve));
      const e: any = {
        ...env,
        GITHUB_GRANTS: {
          getByName: () => ({ sees: async () => ({ ...r.personal, push: true }) }),
        },
        OPENAI_BASE_URL: "https://model.test",
        OPENAI_API_KEY: "x",
        BRAIN_MODEL: "unit",
        BRAIN: {
          getByName: () => ({
            githubBasisStands: async () => true,
            githubWordOutcome: async () => {},
          }),
        },
      };
      vi.stubGlobal("fetch", async () => {
        started++;
        began();
        await paused;
        return Response.json({
          status: "completed",
          output: [say(JSON.stringify({ decision: "veto" }))],
        });
      });
      await runInDurableObject(repoStub, async (_, rs) => {
        const ops = new GitHubOperations(new BrainStore(rs), e);
        expect(await ops.open(r)).toBe(true);
        expect(
          await ops.chat({
            ...actor,
            brain: r.origin.brain,
            id: r.id,
            event: "card:first",
            button: "approve",
          }),
        ).toBe("approved");
      });
      await runInDurableObject(chatStub, async (_, cs) => {
        const db = new BrainStore(cs);
        const routes: any = {
          ...e,
          BRAIN: {
            getByName: (name: string) =>
              name === r.origin.brain
                ? { githubChatInput: (i: any) => chat.input(i) }
                : (env as any).BRAIN.getByName(name),
          },
        };
        const chat = new OperationChat(db, routes);
        expect(chat.register(r, Date.now() + DAY)).toBe(true);
        db.sql.exec(
          "UPDATE outbox SET status='sent',receipt=?,sent_at=? WHERE idem=?",
          JSON.stringify({ subject: "feishu:message:om_q", holder: "" }),
          Date.now() - 1000,
          r.id,
        );
        const event = {
          schema: "2.0",
          header: { event_type: "im.message.receive_v1", tenant_key: "org" },
          event: {
            sender: { sender_type: "user", tenant_key: "org", sender_id: { open_id: "ou_1" } },
            message: {
              message_id: "om_veto",
              chat_id: chatId,
              chat_type: "group",
              message_type: "text",
              content: JSON.stringify({ text: "先别做" }),
              parent_id: "om_q",
              create_time: String(Date.now()),
            },
          },
        };
        const before = Date.now();
        expect(await receiveFeishu(routes, app, event)).toMatchObject({
          accepted: true,
          decision: "filed",
        });
        expect(Date.now() - before).toBeLessThan(1500);
        expect(await receiveFeishu(routes, app, event)).toMatchObject({
          accepted: true,
          decision: "filed",
        });
        expect(started).toBe(0);
      });
      // A new instance sees exactly the input which was acknowledged before the simulated restart.
      await runInDurableObject(repoStub, async (_, rs) => {
        const ops = new GitHubOperations(new BrainStore(rs), e);
        vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
        try {
          const pending = ops.settleWords(Date.now());
          try {
            await working;
            if (mode === "slow interpretation") await vi.advanceTimersByTimeAsync(3100);
            const claimed = await ops.claim(r.id, async () => ({ ok: "ticket" }));
            expect("not" in claimed).toBe(true);
          } finally {
            finish();
            await pending;
          }
        } finally {
          vi.useRealTimers();
        }
        expect(ops.row(r.id).phase).toBe("refused");
        expect(started).toBe(1);
        expect(ops.nextWakeAt()).toBeNull();
      });
    });
  }
});

describe("the shared durable operation owner", () => {
  it.each([
    [true, "暂时连不上 GitHub，没法确认你的回复。我会在期限内再试。"],
    [false, "上一个操作还在等确认，我会在期限内再试。"],
  ] as const)("queues the correct wait notice for the original chat when the operation is visible: %s", async (visible, text) => {
    const request = await fixture();
    const place = vi.spyOn(places, "operationPlaceStands").mockResolvedValue(visible);
    try {
      await runInDurableObject(env.BRAIN.getByName(request.origin.brain), async (brain, state) => {
        const db = new BrainStore(state);
        db.sql.exec("INSERT INTO github_operation_origins(id,proposal,expires) VALUES (?,?,?)",
          request.id, JSON.stringify(request), Date.now() + DAY);
        await brain.githubOperationQuestionWaiting(request);
        expect(db.rows("SELECT target,text FROM outbox WHERE idem=?", request.id + ":question-wait"))
          .toEqual([{ target: JSON.stringify(request.origin.target), text }]);
      });
    } finally {
      place.mockRestore();
    }
  });

  it.each(["posted", "refused", "lost and recovered", "lost and absent", "edited question", "later veto", "temporary edit history", "missing token", "basis unavailable", "incomplete list"] as const)("settles a chat-first approval when the GitHub question is %s", async mode => {
    const r = { ...(await fixture()), repo: "acme/chat-first-" + mode.replaceAll(" ", "-"), installation: "12" };
    const body = operationQuestion(r, "github");
    const question = { id: 1, node: "n1", body, account: 77, login: "app[bot]", bot: true, appId: "42", url: "" };
    const waiting = vi.fn(async () => {});
    const send = vi.fn(async () => ({state: "done", why: "fixture receipt"}));
    const e = { ...env, GITHUB_APP_ID: "42",
      BRAIN: {getByName: () => ({githubBasisStands: async () => mode !== "basis unavailable", githubOperationQuestionWaiting: waiting, githubOperationOutcome: async () => {}})},
      GITHUB_GRANTS: { getByName: () => ({sees: async () => ({...r.personal, push: true}),
        operationStands: async () => true, sendClaimedOperation: send}) },
    } as any;
    const token = vi.spyOn(apps, "githubTokenFor").mockResolvedValue(mode === "missing token" ? undefined : {token: "fixture", installation: "12", expires_at: Date.now()+60_000});
    const post = vi.spyOn(questions, "postApprovalQuestion").mockResolvedValue(
      mode === "posted" || mode === "later veto" ? question : mode === "refused" ? "refused" : "uncertain");
    const comments = vi.spyOn(questions, "pullComments").mockResolvedValue(mode === "incomplete list" ? undefined : mode === "lost and absent" ? [] : [question]);
    const pristine = vi.spyOn(questions, "commentIntegrity").mockResolvedValue(mode !== "edited question");
    if (mode === "temporary edit history") pristine.mockResolvedValueOnce(null);
    const place = vi.spyOn(places, "operationPlaceStands").mockResolvedValue(true);
    try {
      await runInDurableObject(env.BRAIN.getByName("op:repo:" + r.repo), async (_, state) => {
        const db = new BrainStore(state), ops = new GitHubOperations(db, e), runner = new OperationRunner(db, e, ops);
        const discussion = vi.spyOn(ops, "discussion").mockResolvedValue(mode === "later veto" ? {state: "veto"} : {state: "clear", approvals: []});
        expect(await ops.open(r)).toBe(true);
        runner.track(r);
        expect(await ops.chat({...actor, id: r.id, event: "card", button: "approve"})).toBe("approved");
        for (let i = 0; i < 5; i++) await runner.settle(Date.now() + 60_000);
        if (["missing token","basis unavailable","incomplete list"].includes(mode)) {
          expect(waiting).toHaveBeenCalledTimes(1);
          expect(send).not.toHaveBeenCalled();
          expect(ops.row(r.id).phase).toBe("approved");
          return;
        }
        if (mode === "temporary edit history") expect(waiting).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledExactlyOnceWith("fixture", r, body);
        if (mode === "posted" || mode === "lost and recovered") expect(discussion).toHaveBeenCalledWith(r, question);
        expect(send).toHaveBeenCalledTimes(["lost and absent", "edited question", "later veto"].includes(mode) ? 0 : 1);
        const receipt = db.rows<{result:string}>("SELECT result FROM github_operation_jobs WHERE id=?",r.id)[0].result;
        expect(JSON.parse(receipt).state).toBe(["lost and absent", "edited question", "later veto"].includes(mode) ? "refused" : "done");
      });
    } finally { token.mockRestore(); post.mockRestore(); comments.mockRestore(); pristine.mockRestore(); place.mockRestore(); }
  });
  it.each(["card first", "provider first", "edited before proof returns", "withdraw winning reply"] as const)(
    "serializes both ingress callbacks: %s", async order => {
      const r = { ...(await fixture()), installation: "12" };
      const reply = { id: 2, node: "n2", body: "ok", account: 20, login: "member", bot: false, url: "" };
      const question = { ...reply, id: 1, node: "n1", body: "?", bot: true };
      const e = { ...env, BRAIN: { getByName: () => ({ githubBasisStands: async () => true }) },
        GITHUB_GRANTS: { getByName: () => ({ sees: async () => ({ ...r.personal, push: true }) }) } } as any;
      await runInDurableObject(env.BRAIN.getByName("op:repo:" + repo), async (_, state) => {
        const db = new BrainStore(state), ops = new GitHubOperations(db, e);
        expect(await ops.open(r)).toBe(true);
        db.sql.exec("UPDATE github_operations SET github_question=? WHERE id=?", JSON.stringify(question), r.id);
        let resume!: () => void;
        const barrier = new Promise<void>(resolve => { resume = resolve; });
        const proof = { state: "clear" as const, approvals: [reply] };
        vi.spyOn(ops, "discussion").mockResolvedValue(proof).mockImplementationOnce(async () => { await barrier; return proof; });
        const github = (action: string) => ops.comment(r.repoId, r.number, r.installation, action, reply, true);
        const pending = github("created");
        const card = () => ops.chat({ ...actor, id: r.id, event: "decision", button: "approve" });
        if (order === "card first") expect(await card()).toBe("approved");
        if (order === "edited before proof returns") await github("edited");
        resume();
        await pending;
        if (order === "edited before proof returns") {
          expect(ops.row(r.id).phase).toBe("pending");
          expect(ops.row(r.id).winner).toBeNull();
          return;
        }
        if (order === "withdraw winning reply") {
          await github("deleted");
          expect(ops.row(r.id).phase).toBe("withdrawn");
          expect(await card()).toBe("closed");
          return;
        }
        expect(await card()).toBe("approved");
        expect(JSON.parse(ops.row(r.id).winner!).via).toBe(order === "card first" ? "feishu" : "github");
        const claims = await Promise.all([ops.claim(r.id, async () => ({ ok: 1 })), ops.claim(r.id, async () => ({ ok: 2 }))]);
        expect(claims.filter(result => "ok" in result)).toHaveLength(1);
      });
    },
  );

  it.each(["done", "reached", "unknown"] as const)("reopens the claimed job after losing the send response: %s", async outcome => {
    async function run(mode: string) {
      const r = await fixture();
      let writes = 0, reads = 0, notifications = 0;
      const grant = {
        sees: async () => ({ ...r.personal, push: true }),
        operationStands: async () => true,
        sendClaimedOperation: async () => { writes++; throw Error("lost response"); },
        readOperationResult: async (_request: unknown, ticket: WriteTicket) => {
          reads++;
          return readOperation(e, async path => {
            if (path === "/repos/" + r.repo) return { status: 200, body: { id: r.repoId, full_name: r.repo } };
            if (path.includes("/timeline?")) return { status: 200, body: [{ event: "closed",
              actor: { id: outcome === "done" ? ticket.account : ticket.account + 1 },
              created_at: new Date(ticket.started).toISOString() }] };
            return { status: 200, body: { id: r.op.id, number: r.number, state: outcome === "unknown" ? "open" : "closed" } };
          }, r, ticket);
        },
      };
      const e = { ...env, CONNECTOR_DECLARATIONS: mode, BRAIN: { getByName: () => ({ githubBasisStands: async () => true, githubOperationOutcome: async () => { notifications++; } }) },
        GITHUB_GRANTS: { getByName: () => grant } } as any;
      const prompt = await runInDurableObject(env.BRAIN.getByName(r.origin.brain), async (_, state) => {
        const db = new BrainStore(state);
        expect(new OperationChat(db, e).register(r, Date.now() + 60000)).toBe(true);
        const [visible] = db.rows<{ text: string; target: string }>("SELECT text,target FROM outbox WHERE idem=?", r.id);
        return { text: visible.text.replace(r.id, "<proposal>"), target: visible.target };
      });
      const stands = vi.spyOn(places, "operationPlaceStands").mockResolvedValue(true);
      try {
        return await runInDurableObject(env.BRAIN.getByName("op:repo:" + repo), async (_, state) => {
          const reopen = () => {
            const db = new BrainStore(state), ops = new GitHubOperations(db, e);
            return { db, ops, runner: new OperationRunner(db, e, ops) };
          };
          const first = reopen();
          expect(await first.ops.open(r)).toBe(true);
          first.runner.track(r);
          expect(await first.ops.chat({ ...actor, id: r.id, event: "approval", button: "approve" })).toBe("approved");
          await first.runner.settle(Date.now());
          expect(writes).toBe(1);
          expect(first.ops.row(r.id).phase).toBe("claimed");
          const job = first.db.rows<{ticket:string;result:string|null}>("SELECT ticket,result FROM github_operation_jobs WHERE id=?",r.id)[0];
          expect(job.result).toBeNull();
          const now = vi.spyOn(Date,"now").mockReturnValue(JSON.parse(job.ticket).until + 1);
          try {
            const next = reopen();
            await next.runner.settle(Date.now());
            await next.runner.settle(Date.now());
            expect(next.db.rows<{result:string;delivered:number}>("SELECT result,delivered FROM github_operation_jobs WHERE id=?",r.id)
              .map(row => [JSON.parse(row.result).state, row.delivered])).toEqual([[outcome, 1]]);
            expect([writes, reads, notifications]).toEqual([1, 1, 1]);
            const [result] = next.db.rows<{ result: string }>("SELECT result FROM github_operation_jobs WHERE id=?", r.id);
            return { prompt, writes, reads, notifications, result: JSON.parse(result.result), phase: first.ops.row(r.id).phase };
          } finally { now.mockRestore(); first.db.sql.exec("DELETE FROM github_operation_locks WHERE request=?", r.id); }
        });
      } finally { stands.mockRestore(); }
    }
    const native = await run("");
    expect(await run("github-write-shadow")).toEqual(native);
    expect(await run("github-write")).toEqual(native);
  });
});

it("binds all four host ports to the native journal and reuses only a confirmed ordinary gate", async () => {
  const r = await fixture();
  const ctx: Ctx = { tenant: "tenant", agent: "agent", trace: "trace", event: "first", person: null,
    entry: { issuer: "sample", realm: "realm", subject: "member" }, place: "place", resource: "resource", definitionDigest: "definition" };
  const tool = "item.read";
  await runInDurableObject(env.BRAIN.getByName("op:repo:" + repo), async (_, state) => {
    const store = new BrainStore(state), native = new GitHubOperations(store, env);
    const policy = (at: Ctx, live: "wait" | "allow") => () => ({
      store, live,
      scope: { ctx: at, conversation: r.origin.session, tool, revision: 1, executor: {
        connector: "sample", kind: "personalOAuth" as const, entry: at.entry, place: at.place, resource: at.resource,
        basisRevision: "basis", account: "account", grant: "grant", generation: "1",
      } },
      input: { call: at.event, tier: "read" as const, routes: [{ via: "callerReply" as const, as: "personalOAuth" as const }],
        rules: { tool: { mode: "once" as const, via: ["callerReply" as const], revision: "1" } },
        steering: "own" as const, originalCaller: true, owner: "eligible" as const },
    });
    const proofs: OperationProofs<StoredOperation> = {
      async offer(at, key, args) {
        if (key !== tool || args !== at.resource) return null;
        const frozen = JSON.stringify([at, key, args]);
        return { id: at.event, frozen, policy: policy(at, at.event === "first" ? "wait" : "allow"),
          insert() {
            store.sql.exec("INSERT OR IGNORE INTO github_operations(id,proposal,repo_id,number,phase,created,expires) VALUES(?,?,?,?,'pending',?,?)",
              at.event, frozen, r.repoId, r.number, Date.now(), Date.now() + DAY);
            store.sql.exec("INSERT OR IGNORE INTO github_operation_jobs(id,due) VALUES(?,?)", at.event, Date.now());
          } };
      },
      async decide(at, id, via, evidence) {
        if (id !== at.event || via !== "callerReply" || evidence !== "verified") return null;
        return { verdict: "approve", winner: evidence, current: () => true, record() {}, policy: policy(at, "allow") };
      },
      async verify(at, id) {
        return at.event === id ? { ok: { target: ctx.resource, expires: Date.now() + DAY, due: Date.now(), encodedTicket: "{}" } } : { not: "wrong call" };
      },
      receipt(at, _ticket, result) { return { id: at.event, outcome: result.outcome, encoded: JSON.stringify(result) }; },
    };
    const ports = bindOperationPorts(native.lifecycle, proofs);
    expect(await ports.offer(ctx, tool, ctx.resource)).toBe(ctx.event);
    expect(await ports.decide(ctx, ctx.event, "providerReply", "verified")).toBe("ineligible");
    expect(await ports.claim(ctx, ctx.event)).toBeNull();
    expect(await ports.decide(ctx, ctx.event, "callerReply", "verified")).toBe("approved");
    const reopened = bindOperationPorts(new GitHubOperations(new BrainStore(state), env).lifecycle, proofs);
    const next = { ...ctx, event: "next" };
    expect(await reopened.offer(next, tool, next.resource)).toBe(next.event);
    const claim = await ports.claim(ctx, ctx.event);
    expect(claim).not.toBeNull();
    expect(await reopened.claim(ctx, ctx.event)).toBeNull();
    expect(await reopened.decide(ctx, ctx.event, "callerReply", "verified")).toBe("late");
    const receipt = { outcome: "done" as const, evidence: ["receipt"] };
    await expect(reopened.settle(next, claim!, receipt)).rejects.toThrow("unverified");
    await expect(reopened.settle(ctx, { ticket: "other" }, receipt)).rejects.toThrow("unverified");
    await reopened.settle(ctx, claim!, receipt);
    await reopened.settle(ctx, claim!, { outcome: "unknown", evidence: [] });
    expect(JSON.parse(store.rows<{result:string}>("SELECT result FROM github_operation_jobs WHERE id=?",ctx.event)[0].result)).toEqual(receipt);
  });
});

describe("recovering the target lock of a GitHub operation", () => {
  it("releases only the unsent claim and obtains a new ticket after the provider delay", async () => {
    const r = await fixture(), start = Date.now(), due = start + 90_000;
    const send = vi.fn().mockResolvedValueOnce({state:"not_sent",why:"rate limited",retryAt:due,status:429})
      .mockResolvedValueOnce({state:"done",why:"accepted"});
    const e = {...env, BRAIN:{getByName:()=>({githubBasisStands:async()=>true})},
      GITHUB_GRANTS:{getByName:()=>({sees:async()=>({...r.personal,push:true}), operationStands:async()=>true, sendClaimedOperation:send})}} as any;
    const place = vi.spyOn(places, "operationPlaceStands").mockResolvedValue(true);
    const now = vi.spyOn(Date,"now").mockReturnValue(start);
    try {
      await runInDurableObject(env.BRAIN.getByName("op:repo:" + repo), async (_, state) => {
        const db = new BrainStore(state), ops = new GitHubOperations(db,e);
        const runner = () => new OperationRunner(db,e,ops);
        expect(await ops.open(r)).toBe(true);
        runner().track(r);
        await ops.chat({...actor,id:r.id,event:"card",button:"approve"});
        await runner().settle(start);
        expect(db.rows("SELECT target FROM github_operation_locks WHERE request=?",r.id)).toEqual([]);
        expect(ops.row(r.id).phase).toBe("approved");
        expect(db.rows("SELECT result,nonce,ticket,due FROM github_operation_jobs WHERE id=?", r.id))
          .toEqual([{result:null,nonce:null,ticket:null,due}]);
        now.mockReturnValue(due-1);
        await runner().settle(due-1);
        expect(send).toHaveBeenCalledTimes(1);
        now.mockReturnValue(due);
        await runner().settle(due);
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls[0][2]).not.toBe(send.mock.calls[1][2]);
      });
    } finally {now.mockRestore(); place.mockRestore();}
  });
  it("caps short rate limits at five attempts across restarts and ignores an outsider's denial", async () => {
    const r = {...await fixture(), repo:"acme/repeated-throttle"}, start = Date.now();
    const clock = vi.spyOn(Date,"now").mockReturnValue(start);
    const place = vi.spyOn(places,"operationPlaceStands").mockResolvedValue(true);
    try {
      await runInDurableObject(env.BRAIN.getByName("op:repo:" + r.repo), async (_,state) => {
        const db = new BrainStore(state);
        const send = vi.fn(async () => {
          await ops.chat({...actor, id:r.id, event:"foreign-deny", person:"ou_foreign", button:"deny"});
          return {state:"not_sent",status:429,why:"throttled",retryAt:Date.now()+1000};
        });
        const outcome = vi.fn(async () => {});
        const e = {...env, BRAIN:{getByName:()=>({githubBasisStands:async()=>true,githubOperationOutcome:outcome})},
          GITHUB_GRANTS:{getByName:()=>({sees:async()=>({...r.personal,push:true}),operationStands:async()=>true,sendClaimedOperation:send})}} as any;
        const ops = new GitHubOperations(db,e), runner = () => new OperationRunner(db,e,ops);
        expect(await ops.open(r)).toBe(true);
        runner().track(r);
        await ops.chat({...actor,id:r.id,event:"card",button:"approve"});
        for (let n = 0; n < 5; n++) {
          const at = start + n*30_000;
          clock.mockReturnValue(at);
          await runner().settle(at);
          expect(send).toHaveBeenCalledTimes(n+1);
          if (n < 4) expect(runner().nextWakeAt()).toBe(at+30_000);
        }
        expect(ops.row(r.id).phase).toBe("withdrawn");
        expect(db.rows("SELECT request FROM github_operation_locks WHERE request=?",r.id)).toEqual([]);
        await runner().settle(Date.now());
        expect(outcome).toHaveBeenCalledWith(r, expect.objectContaining({state:"refused",throttleEnded:true}),false);
        expect(send).toHaveBeenCalledTimes(5);
      });
    } finally {clock.mockRestore();place.mockRestore();}
  });
  it.each([true,false])("checks the broker's duplicate marker before declaring an expired send unsent: %s", async sent => {
    const r = await fixture(), id = r.id, nonce = "once", repoBrain = "op:repo:" + r.repo;
    const until = Date.now()-1;
    const ticket: WriteTicket = {credential:"personal",account:r.personal!.account,started:until-30_000,until};
    const e = {...env,BRAIN:{getByName:()=>({githubOperationHeld:async()=>({request:r,ticket})})}} as any;
    await runInDurableObject(env.GITHUB_GRANTS.getByName(r.personal!.grant), async (_,state) => {
      const grant = new GithubGrant(state,e);
      await state.storage.put("operation_sends",sent ? {[id+":"+nonce]:until} : {});
      const read = vi.spyOn(grant,"readOperationResult").mockResolvedValue({state:"unknown",why:"readback"});
      expect((await grant.sendClaimedOperation(repoBrain,id,nonce)).state).toBe(sent ? "unknown" : "not_sent");
      expect(read).toHaveBeenCalledTimes(sent ? 1 : 0);
    });
  });
  it.each(["veto card", "new words"])("does not reuse an approval after a late %s during a throttled send", async mode => {
    const r = {...await fixture(), repo: mode === "veto card" ? "acme/veto-card" : "acme/late-words"};
    const at = Date.now(), expires = at + 8_000;
    await runInDurableObject(env.BRAIN.getByName("op:repo:" + r.repo), async (_, state) => {
      const db = new BrainStore(state);
      const send = vi.fn(async (_brain:string, id:string, nonce:string) => {
        expect(runner.held(id, nonce)?.ticket.until).toBeLessThanOrEqual(expires);
        const late = {...actor, id, event:"second-interaction"};
        expect(mode === "veto card" ? await ops.chat({...late, button:"deny"})
          : ops.fileWords({...late,words:"wait"})).toBe("late");
        return {state:"not_sent", why:"rate limited", retryAt:at+4_000};
      });
      const e = {...env,BRAIN:{getByName:()=>({githubBasisStands:async()=>true})},
        GITHUB_GRANTS:{getByName:()=>({sees:async()=>({...r.personal,push:true}),operationStands:async()=>true,sendClaimedOperation:send})}} as any;
      const ops = new GitHubOperations(db,e), runner = new OperationRunner(db,e,ops);
      const stands = vi.spyOn(places, "operationPlaceStands").mockResolvedValue(true);
      try {
        expect(await ops.open(r)).toBe(true);
        db.sql.exec("UPDATE github_operations SET expires=? WHERE id=?",expires,r.id);
        runner.track(r);
        await ops.chat({...actor,id:r.id,event:"first-card",button:"approve"});
        await runner.settle(Date.now());
        expect(send).toHaveBeenCalledTimes(1);
        expect(ops.row(r.id).phase).toBe("withdrawn");
        expect(db.rows("SELECT target FROM github_operation_locks WHERE request=?",r.id)).toEqual([]);
      } finally { stands.mockRestore(); }
    });
  });
  it.each(["unstarted", "legacy", "dispatched"])("recovers an expired %s send ticket without guessing", async mode => {
    const r = {...await fixture(), repo: "acme/recovery-" + mode}, start = Date.now(), due = start - 1000;
    const ticket: WriteTicket = {credential:"personal",account:10,started:due-30_000,until:due,
      ...(mode === "legacy" ? {} : {dispatchStarted:mode === "dispatched"})};
    const read = vi.fn(async () => ({state:"unknown", why:"no receipt"}));
    const e = {...env, GITHUB_GRANTS:{getByName:()=>({readOperationResult:read})}} as any;
    await runInDurableObject(env.BRAIN.getByName("op:repo:" + r.repo), async (_, state) => {
      const db = new BrainStore(state), ops = new GitHubOperations(db,e), runner = new OperationRunner(db,e,ops);
      expect(await ops.open(r)).toBe(true);
      runner.track(r);
      db.sql.exec("UPDATE github_operations SET phase='claimed',winner=? WHERE id=?",
        JSON.stringify({via:"feishu",account:10,event:"card"}),r.id);
      db.sql.exec("UPDATE github_operation_jobs SET nonce='ticket', ticket=?,due=? WHERE id=?",JSON.stringify(ticket),due,r.id);
      db.sql.exec("INSERT INTO github_operation_locks VALUES(?,?,?)","55:7",r.id,start+60_000);
      await runner.settle(start);
      const locks = db.rows("SELECT request FROM github_operation_locks WHERE request=?",r.id);
      expect(locks.length).toBe(mode === "unstarted" ? 0 : 1);
      expect(read).toHaveBeenCalledTimes(mode === "unstarted" ? 0 : 1);
      expect(ops.row(r.id).phase).toBe(mode === "unstarted" ? "approved" : "claimed");
    });
  });
});
