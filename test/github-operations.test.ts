import { assertConnectorParity } from "./assert-connector-parity";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GitHubOperations } from "../src/brain/github-operations";
import { OperationChat } from "../src/brain/github-operation-chat";
import { BrainStore } from "../src/brain/store";
import { grantName } from "../src/connectors/github-grant";
import {
  DAY,
  operationQuestion,
  REASK,
  REASK_AFTER,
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
      if (u.pathname === "/graphql") {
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
    if (mode === "edited question") expect(result.state).toBe("invalid");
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
        const pending = ops.settleWords(Date.now());
        await working;
        if (mode === "slow interpretation")
          await new Promise((resolve) => setTimeout(resolve, 3100));
        const claimed = await ops.claim(r.id, async () => ({ ok: "ticket" }));
        expect("not" in claimed).toBe(true);
        finish();
        await pending;
        expect(ops.row(r.id).phase).toBe("refused");
        expect(started).toBe(1);
        expect(ops.nextWakeAt()).toBeNull();
      });
    });
  }
});
