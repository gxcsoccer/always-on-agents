import { assertConnectorParity } from "./assert-connector-parity";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { approvedRoute, sendApprovedWrite } from "../src/connectors/github-approved-write";
import { reviewSourcesVisible } from "../src/connectors/github-personal-review";
import { receiveFeishu } from "../src/connectors/feishu";
import type { OperationRequest } from "../src/connectors/github-operation";
import {
  APP,
  ORG,
  PUBLIC,
  PRIVATE,
  TENANT,
  authorised,
  consent,
  linkOn,
  useGithubInstallation,
  rest,
  rowsOf,
  setupGithubWorld,
  someone,
  world,
} from "./github-world";
import { call, model, say, toolOutputs, wake } from "./helpers";

afterEach(() => vi.unstubAllGlobals());
const head = "a".repeat(40);
function proposal(): OperationRequest {
  return {
    id: "gh-op:" + "1".repeat(64),
    repo: PUBLIC,
    repoId: 11,
    number: 19,
    op: {
      kind: "review",
      id: 71,
      head,
      verdict: "REQUEST_CHANGES",
      body: "Please document the timeout.",
    },
    personal: { account: 35, generation: 1, mark: "mark", grant: "a".repeat(64) },
    origin: {
      brain: "gh:user:ou_r",
      session: "s",
      basis: [],
      person: "ou_r",
      app: "cli",
      org: "org",
      target: { connector: "feishu", address: {} },
      call: "c",
    },
  };
}

assertConnectorParity();

describe("formal review can only use the original person's grant", () => {
  it.each(["APPROVE", "REQUEST_CHANGES"])("routes %s only on the create endpoint", (verdict) => {
    const path = "/repos/" + PUBLIC + "/pulls/19/reviews",
      body = { event: verdict, body: "requested", commit_id: head };
    expect(approvedRoute("POST", path, body)).toEqual({
      number: 19,
      asked: { kind: "review", verdict, body: "requested", sha: head },
    });
    expect(approvedRoute("POST", path + "/3/events", body)).toBeUndefined();
    expect(approvedRoute("POST", path, { ...body, comments: [] })).toBeUndefined();
    expect(approvedRoute("POST", path, { event: "COMMENT", body: "hello" })).toBeUndefined();
    expect(approvedRoute("POST", path, { event: "REQUEST_CHANGES", body: "  " })).toBeUndefined();
  });
  it("keeps restricted or foreign reads out of a formal review body", () => {
    const source = (repo: string, path: string) => ({
      connector: "github",
      tool: "github_api",
      args: JSON.stringify({ repo, what: "api", path: "/repos/" + repo + path }),
    });
    expect(reviewSourcesVisible(PUBLIC, [source(PUBLIC, "/pulls/19/files")])).toBe(true);
    for (const path of [
      "/security-advisories",
      "/releases/2",
      "/pulls/19/reviews",
      "/environments",
      "/anything-unknown",
    ])
      expect(reviewSourcesVisible(PUBLIC, [source(PUBLIC, path)])).toBe(false);
    expect(reviewSourcesVisible(PUBLIC, [source("acme/other", "/pulls/19")])).toBe(false);
    expect(reviewSourcesVisible(PUBLIC, [{ connector: "docs", tool: "read", args: "{}" }])).toBe(
      false,
    );
  });
  it("treats a permission 403 on a personal review as terminal", async () => {
    vi.stubGlobal("fetch", async () => Response.json({message:"Forbidden"}, {status:403,headers:{"retry-after":"1"}}));
    expect(await sendApprovedWrite("fixture",proposal(),{credential:"personal",account:35,started:Date.now(),until:Date.now()+30_000}))
      .toMatchObject({state:"refused",status:403});
  });
  it("defers a personal review on a secondary rate limit without reading it back", async () => {
    const at = Date.now(), reply = vi.fn(async () => Response.json({message:"secondary rate limit"}, {status:403}));
    vi.stubGlobal("fetch", reply);
    const result = await sendApprovedWrite("fixture", proposal(), {credential:"personal", account:35, started:at, until:at+30_000});
    expect(result).toMatchObject({state:"not_sent", status:403});
    expect(result.state === "not_sent" && result.retryAt).toBeGreaterThanOrEqual(at + 60_000);
    expect(reply).toHaveBeenCalledTimes(1);
  });
  it.each([
    "own",
    "different author",
    "different head",
    "different text",
    "two matches",
    "app identity",
  ])("reconciles a lost response without a second vote: %s", async (mode) => {
    const r = proposal(),
      at = Date.now(),
      op = r.op as Extract<OperationRequest["op"], { kind: "review" }>;
    let posted = 0;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (init?.method === "POST") {
        posted++;
        expect(JSON.parse(String(init.body))).toEqual({
          event: op.verdict,
          body: op.body,
          commit_id: head,
        });
        throw new Error("reply lost");
      }
      if (path === "/repos/" + PUBLIC) return Response.json({ id: 11, full_name: PUBLIC });
      if (path.endsWith("/pulls/19")) return Response.json({ id: 71, base: { repo: { id: 11 } } });
      const row = {
        id: 123,
        user: { id: mode === "different author" ? 999 : 35 },
        submitted_at: new Date(at).toISOString(),
        body: mode === "different text" ? "other" : op.body,
        state: "CHANGES_REQUESTED",
        commit_id: mode === "different head" ? "b".repeat(40) : head,
        pull_request_url: "https://api.github.com/repos/" + PUBLIC + "/pulls/19",
      };
      return Response.json(mode === "two matches" ? [row, { ...row, id: 124 }] : [row]);
    });
    let accepted = false;
    const receipt = await sendApprovedWrite("personal", r, {
      account: 35,
      credential: mode === "app identity" ? "installation" : "personal",
      started: at,
      until: at + 30000,
    }, undefined, undefined, () => { accepted = true; });
    expect(accepted).toBe(false); // The POST reply was lost, even if readback later finds a matching review.
    expect(posted).toBe(mode === "app identity" ? 0 : 1);
    expect(receipt.state).toBe(
      mode === "own" ? "done" : mode === "app identity" ? "not_sent" : "unknown",
    );
  });
});

describe("an explicit formal review request from Feishu", () => {
  beforeEach(setupGithubWorld);
  it.each(["APPROVE", "REQUEST_CHANGES", "read the PR before requesting changes", "self review", "changed head"])("%s", async (mode) => {
    const readFirst = mode === "read the PR before requesting changes";
    const targetRepo = readFirst ? PRIVATE : PUBLIC;
    const person = someone();
    world.repos.get(targetRepo)!.members.push(person.account);
    const alone = await authorised(person),
      old = globalThis.fetch,
      repoId = world.repos.get(targetRepo)!.id;
    let current = head,
      votes = 0,
      actor = mode === "self review" ? person.account : 9527;
    const verdict = mode === "REQUEST_CHANGES" || readFirst ? "REQUEST_CHANGES" : "APPROVE",
      words = verdict === "APPROVE" ? "Looks good." : "Please fix the retry count.";
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input)),
        data = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (u.host === "model.test" && data?.text?.format?.name === "requested_github_operation")
        return Response.json({
          status: "completed",
          output: [say(JSON.stringify({ requested: true }))],
        });
      if (u.host === "api.github.com" && u.pathname === "/repos/" + targetRepo + "/pulls/19")
        return Response.json({
          id: 71,
          number: 19,
          state: "open",
          merged: false,
          base: { repo: { id: repoId } },
          head: { sha: current },
          user: { id: actor },
        });
      if (
        u.host === "api.github.com" &&
        u.pathname.endsWith("/pulls/19/reviews") &&
        init?.method === "POST"
      ) {
        const token = new Headers(init.headers).get("authorization")!.slice(7);
        expect(world.tokens.get(token)?.account).toBe(person.account);
        expect(data).toEqual({ event: verdict, body: words, commit_id: head });
        votes++;
        return Response.json({
          id: 123,
          user: { id: person.account },
          submitted_at: new Date().toISOString(),
          state: verdict === "APPROVE" ? "APPROVED" : "CHANGES_REQUESTED",
          body: words,
          commit_id: head,
          pull_request_url: "https://api.github.com/repos/" + targetRepo + "/pulls/19",
        });
      }
      return old(input, init);
    });
    model.replies(
      ...(readFirst ? [[call("github_api", { method: "GET", repo: targetRepo, path: "/repos/" + targetRepo + "/pulls/19", body: null })]] : []),
      [
        call("github_api", {
          method: "POST",
          repo: targetRepo,
          path: "/repos/" + targetRepo + "/pulls/19/reviews",
          body: JSON.stringify({ event: verdict, body: words }),
        }),
      ],
      [say("")],
    );
    await alone.saysViaFeishu(
      "Please submit a formal " + verdict + " review for " + targetRepo + "#19: " + words,
    );
    const cards = await rowsOf(
      alone.stub,
      "SELECT idem,receipt,ask FROM outbox WHERE idem LIKE 'gh-op:%' AND ask IS NOT NULL",
    );
    if (readFirst) {
      expect(toolOutputs()).toContainEqual(expect.objectContaining({
        by: "person", status: 200, body: expect.objectContaining({ id: 71, number: 19 }),
      }));
    }
    if (mode === "self review") {
      expect(cards).toHaveLength(0);
      expect(votes).toBe(0);
      return;
    }
    expect(cards).toHaveLength(1);
    const card = cards[0],
      id = card.idem;
    const repoBrain = (env as any).BRAIN.getByName(TENANT + ":repo:" + targetRepo);
    const stored = JSON.parse(
      (await rowsOf(repoBrain, "SELECT proposal FROM github_operations WHERE id=?", id))[0]
        .proposal,
    );
    expect(stored.installation).toBeUndefined();
    expect(stored.personal.account).toBe(person.account);
    expect(votes).toBe(0);
    const msg = JSON.parse(card.receipt).subject.slice("feishu:message:".length);
    const event = {
      header: { event_type: "card.action.trigger", event_id: "review", tenant_key: ORG },
      event: {
        operator: { tenant_key: ORG, open_id: person.openId },
        action: { value: { aoa: "github_operation", decision: "approve", q: id, to: "user" } },
        context: { open_chat_id: "oc_" + person.openId, open_message_id: msg },
      },
    };
    expect(((await receiveFeishu(env as any, APP, event)) as any).toast.content).toContain("同意");
    if (mode === "changed head") current = "b".repeat(40);
    await wake(repoBrain);
    await wake(repoBrain);
    await rest(alone.stub);
    expect(votes).toBe(mode === "changed head" ? 0 : 1);
    if (env.RUN_OUTCOMES === "record") {
      const history = await runInDurableObject(await person.grant(), (_i,state) =>
        state.storage.get<{items:{run:{scope:string;turn_id:string}}[]}>("console-run-uses"));
      const uses = history?.items ?? [];
      expect(uses).toHaveLength(mode === "changed head" ? 0 : 1);
      if (uses.length) {
        expect(uses[0].run.scope).toBe(TENANT + ":user:" + person.openId);
        const turns = await rowsOf(alone.stub, "SELECT turn FROM turn_origins WHERE kind='run' AND turn=?",uses[0].run.turn_id);
        expect(turns.length).toBeGreaterThan(0);
      }
    }
    const result = JSON.parse(
      (await rowsOf(repoBrain, "SELECT result FROM github_operation_jobs WHERE id=?", id))[0]
        .result,
    );
    expect(result.state).toBe(mode === "changed head" ? "refused" : "done");
    if (votes) expect(result.reviewId).toBe(123);
  });
});

describe("a first personal grant for a group operation", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation("413");
  it.each(["close", "review", "replaced repository", "different explicit head"])(
    "private unlinked repository: %s",
    async (mode) => {
      const person = someone(),
        room = "oc_private_" + person.openId,
        group = person.at(room);
      const repo = world.repos.get(PRIVATE)!;
      repo.members.push(person.account);
      const old = globalThis.fetch,
        item = "/repos/" + PRIVATE + "/pulls/19";
      const readers: (number | undefined)[] = [];
      let writes = 0;
      vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
        const u = new URL(input instanceof Request ? input.url : String(input));
        if (
          u.host === "model.test" &&
          typeof init?.body === "string" &&
          JSON.parse(init.body).text?.format?.name === "requested_github_operation"
        )
          return Response.json({
            status: "completed",
            output: [say(JSON.stringify({ requested: true }))],
          });
        if (u.host === "api.github.com" && u.pathname.startsWith(item)) {
          if ((init?.method ?? "GET") !== "GET") writes++;
          readers.push(
            world.tokens.get((new Headers(init?.headers).get("authorization") ?? "").slice(7))
              ?.account,
          );
          return Response.json({
            id: 82,
            number: 19,
            state: "open",
            merged: false,
            base: { repo: { id: repo.id } },
            head: { sha: head },
            user: { id: 9123 },
          });
        }
        return old(input, init);
      });
      const close = mode === "close";
      const args = {
        method: close ? "PATCH" : "POST",
        repo: PRIVATE,
        path: close ? item : item + "/reviews",
        body: JSON.stringify(
          close
            ? { state: "closed" }
            : {
                event: "APPROVE",
                commit_id: mode === "different explicit head" ? "b".repeat(40) : head,
              },
        ),
      };
      model.replies([call("github_api", args)], [say("")]);
      await group.saysViaFeishu(
        "Please " + (close ? "close" : "formally approve") + " " + PRIVATE + "#19",
      );
      expect(readers).toEqual([]);
      const [wait] = await rowsOf(
        group.stub,
        "SELECT events FROM continuations WHERE status='waiting'",
      );
      expect(JSON.parse(wait.events).githubOperation).toMatchObject({
        repo: PRIVATE,
        repoId: repo.id,
        number: 19,
      });
      if (mode === "replaced repository") repo.id++;
      expect((await consent(linkOn(person.onlyIn(room)[0]), person.account)).status).toBe(200);
      await group.settle();
      expect(writes).toBe(0);
      expect(readers.every((id) => id === person.account)).toBe(true);
      const questions = await rowsOf(
        group.stub,
        "SELECT id FROM outbox WHERE ask IS NOT NULL AND status='sent'",
      );
      expect(questions).toHaveLength(close || mode === "review" ? 1 : 0);
      if (close || mode === "review") expect(readers).not.toHaveLength(0);
      else
        expect(
          await rowsOf(
            group.stub,
            "SELECT id FROM outbox WHERE idem LIKE 'settled:%' AND status='sent'",
          ),
        ).toHaveLength(1);
    },
  );
  it.each([
    "approve",
    "DM fallback",
    "other account",
    "recalled",
    "edited",
    "different head",
    "expired",
    "expired after edit",
  ])("%s", async (mode) => {
    const person = someone(),
      room = "oc_first_review_" + person.openId,
      group = person.at(room);
    const other = someone();
    if (mode === "other account") await authorised(other);
    const parent = "om_watch_review";
    world.messages.set(parent, {
      chat: room,
      by: "ou_bot",
      text: "PR updated https://github.com/" + PUBLIC + "/pull/19",
    });
    const repo = world.repos.get(PUBLIC)!;
    repo.members.push(person.account);
    const old = globalThis.fetch;
    let current = head,
      votes = 0;
    const words = "Please document the timeout.";
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      const data = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (mode === "DM fallback" && u.pathname.endsWith("/ephemeral/v1/send"))
        return Response.json({ code: 230099, msg: "private card unavailable" }, { status: 400 });
      if (u.host === "model.test" && data?.text?.format?.name === "requested_github_operation")
        return Response.json({
          status: "completed",
          output: [say(JSON.stringify({ requested: true }))],
        });
      if (u.host === "api.github.com" && u.pathname === "/repos/" + PUBLIC + "/pulls/19")
        return Response.json({
          id: 71,
          number: 19,
          state: "open",
          merged: false,
          base: { repo: { id: repo.id } },
          head: { sha: current },
          user: { id: 9527 },
        });
      if (
        u.host === "api.github.com" &&
        u.pathname.endsWith("/pulls/19/reviews") &&
        init?.method === "POST"
      ) {
        const token = new Headers(init.headers).get("authorization")!.slice(7);
        expect(world.tokens.get(token)?.account).toBe(person.account);
        expect(data).toEqual({ event: "REQUEST_CHANGES", body: words, commit_id: head });
        votes++;
        return Response.json({
          id: 123,
          user: { id: person.account },
          submitted_at: new Date().toISOString(),
          state: "CHANGES_REQUESTED",
          body: words,
          commit_id: head,
          pull_request_url: "https://api.github.com/repos/" + PUBLIC + "/pulls/19",
        });
      }
      return old(input, init);
    });
    model.replies(
      [
        call("github_api", {
          method: "POST",
          repo: PUBLIC,
          path: "/repos/" + PUBLIC + "/pulls/19/reviews",
          body: JSON.stringify({ event: "REQUEST_CHANGES", body: words }),
        }),
      ],
      [say("")],
    );
    const message = await group.saysViaFeishu(
      "请对这条 PR 提交正式的 REQUEST_CHANGES：" + words,
      parent,
    );
    const cards = mode === "DM fallback" ? person.directly("interactive") : person.onlyIn(room);
    expect(cards).toHaveLength(1);
    const link = linkOn(cards[0]);
    const approval = () =>
      rowsOf(
        group.stub,
        "SELECT idem,receipt FROM outbox WHERE idem LIKE 'gh-op:%' AND ask IS NOT NULL",
      );
    expect(await approval()).toHaveLength(0);
    const [before] = await rowsOf(
      group.stub,
      "SELECT id,events FROM continuations WHERE status='waiting'",
    );
    expect(JSON.parse(before.events).githubOperation.target).toMatchObject({
      head,
      body: words,
      verdict: "REQUEST_CHANGES",
    });
    expect(votes).toBe(0);
    const expired = mode.startsWith("expired");
    if (expired) {
      if (mode === "expired after edit") world.received.get(message)!.body.content = JSON.stringify({text:"Please wait."});
      await rowsOf(
        group.stub,
        "UPDATE continuations SET until=? WHERE id=?",
        Date.now() - 1,
        before.id,
      );
      await rest(group.stub);
    }
    if (mode === "recalled") {
      await receiveFeishu(env as any, APP, {
        schema: "2.0",
        header: {
          event_type: "im.message.recalled_v1",
          tenant_key: ORG,
          app_id: APP.app_id,
          create_time: String(Date.now()),
        },
        event: {
          message_id: message,
          chat_id: room,
          recall_time: String(Date.now()),
          recall_type: "message_owner",
        },
      });
    }
    if (mode === "edited")
      world.received.get(message)!.body.content = JSON.stringify({ text: "Please wait." });
    if (mode === "different head") current = "b".repeat(40);
    const result = await consent(link, mode === "other account" ? other.account : person.account);
    if (!expired) expect(result.status).toBe(mode === "other account" ? 403 : 200);
    await group.settle();
    const repoBrain = (env as any).BRAIN.getByName(TENANT + ":repo:" + PUBLIC);
    const questions = await approval();
    expect(votes).toBe(0);
    if (mode !== "approve" && mode !== "DM fallback") {
      expect(questions).toHaveLength(0);
      await wake(repoBrain);
      expect(votes).toBe(0);
      const notices = await rowsOf(
        group.stub,
        "SELECT idem,text FROM outbox WHERE (idem LIKE 'refused:%' OR idem LIKE 'settled:%' OR idem LIKE 'unverified_message:%' OR idem LIKE 'over:%' OR idem LIKE 'operation-stopped:%') AND status='sent'",
      );
      expect(notices).toHaveLength(expired ? 0 : 1);
      if (expired) {
        await rest(group.stub);
        const expiry = await rowsOf(group.stub, "SELECT text,status FROM outbox WHERE idem=?", "operation-expired:" + before.id);
        const notice = mode === "expired" ? {text:"这次 GitHub 请求的审批已过期，操作未执行。",status:"sent"} : {text:"",status:"void"};
        expect(expiry).toEqual(env.RUN_OUTCOMES === "record" ? [notice] : []);
      }
      if (mode === "other account") expect(notices[0].text).toContain("GitHub 账号");
      return;
    }
    expect(questions).toHaveLength(1);
    const [{ idem: id, receipt }] = questions;
    const event = {
      header: { event_type: "card.action.trigger", event_id: "first-review", tenant_key: ORG },
      event: {
        operator: { tenant_key: ORG, open_id: person.openId },
        action: { value: { aoa: "github_operation", decision: "approve", q: id, to: "chat" } },
        context: {
          open_chat_id: room,
          open_message_id: JSON.parse(receipt).subject.slice("feishu:message:".length),
        },
      },
    };
    await receiveFeishu(env as any, APP, event);
    await receiveFeishu(env as any, APP, event);
    await wake(repoBrain);
    await wake(repoBrain);
    await rest(group.stub);
    expect(votes).toBe(1);
  });
});
