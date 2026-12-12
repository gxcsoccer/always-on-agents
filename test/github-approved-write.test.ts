import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvedRoute,
  freezeWrite,
  operationReadback,
  sendApprovedWrite,
  targetStands,
} from "../src/connectors/github-approved-write";
import { handleGithubWebhook } from "../src/connectors/github";
import { receiveFeishu } from "../src/connectors/feishu";
import {
  APP,
  ORG,
  PUBLIC,
  TENANT,
  authorised,
  rest,
  rowsOf,
  setupGithubWorld,
  someone,
  useGithubInstallation,
  world,
} from "./github-world";
import { call, model, modelCalls, say, wake } from "./helpers";
import type { OperationRequest } from "../src/connectors/github-operation";

afterEach(() => vi.unstubAllGlobals());
const head = "a".repeat(40),
  base = "b".repeat(40),
  commit = "c".repeat(40),
  repo = "acme/demo";
function pull() {
  return {
    number: 7,
    id: 700,
    state: "open",
    draft: false,
    merged: false,
    mergeable: true,
    head: { sha: head, ref: "feature", repo: { id: 33 } },
    base: { sha: base, ref: "main", repo: { id: 33 } },
  };
}
function request(op: OperationRequest["op"]): OperationRequest {
  return {
    id: "gh-op:" + "a".repeat(64),
    repo,
    repoId: 33,
    number: 7,
    op,
    origin: {
      brain: "op:user:test",
      person: "test",
      app: "app",
      org: "org",
      session: "test",
      call: "call",
      target: { connector: "feishu", address: {} },
      basis: [],
    },
  };
}
function api(obj = pull()) {
  return async (path: string) => ({
    status: 200,
    body: path === "/repos/" + repo ? { id: 33, full_name: repo } : obj,
  });
}

describe("only a frozen close or merge can be sent", () => {
  it.each([
    ["PATCH", "issues/7", { state: "closed", title: "new" }],
    ["PATCH", "pulls/7", { state: "open" }],
    ["PUT", "pulls/7/merge", { force: true }],
    ["PUT", "pulls/7/merge", { sha: "abc" }],
    ["PUT", "issues/7/merge", {}],
    ["DELETE", "issues/7", {}],
  ])("unapproved effect %s %s %j", (method, path, body) => {
    expect(
      approvedRoute(method as string, "/repos/" + repo + "/" + path, body as object),
    ).toBeUndefined();
  });
  it("normalizes the GitHub issue view of a pull request before locking", async () => {
    const get = async (p: string) =>
      p.endsWith("/issues/7")
        ? { status: 200, body: { ...pull(), id: 111, pull_request: {} } }
        : api()(p);
    expect(await freezeWrite(get, repo, 33, 7, { kind: "close", object: "issue" })).toMatchObject({
      ok: { kind: "close", object: "pull", id: 700 },
    });
  });
  it("captures item title alongside the frozen op without breaking targetStands when title is edited", async () => {
    const first = await freezeWrite(api({ ...pull(), title: "  Original   title  " } as any), repo, 33, 7, { kind: "close", object: "pull" });
    expect(first).toMatchObject({ ok: { kind: "close", object: "pull", id: 700, state: "open" }, title: "Original title" });
    expect(first.ok).not.toHaveProperty("title");
    expect(await targetStands(api({ ...pull(), title: "Edited title" } as any), request(first.ok!))).toBe(true);
  });
  it.each([
    { values: [null, true], phase: "proposal" as const, allowed: true, reads: 2 },
    { values: [null], phase: "proposal" as const, allowed: false, reads: 4 },
    { values: [false], phase: "proposal" as const, allowed: false, reads: 1 },
    { values: [false], phase: "claim" as const, allowed: false, reads: 1 },
    { values: [null], phase: "claim" as const, allowed: true, reads: 4 },
  ])("mergeability $values at $phase", async ({ values, phase, allowed, reads }) => {
    const asked = { kind: "merge", method: "squash" } as const;
    const frozen = await freezeWrite(api(), repo, 33, 7, asked);
    expect(frozen.ok).not.toHaveProperty("mergeable");
    const r = request(frozen.ok!);
    let read = 0;
    const get = async (path: string) => path.endsWith("/pulls/7")
      ? { status: 200, body: { ...pull(), mergeable: values[Math.min(read++, values.length - 1)] } }
      : api()(path);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = phase === "claim" ? targetStands(get, r) : freezeWrite(get, repo, 33, 7, asked).then(result => !!result.ok);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await pending).toBe(allowed);
    } finally {
      vi.useRealTimers();
    }
    expect(read).toBe(reads);
    if (phase === "claim" && allowed) {
      const send = vi.fn(() => Promise.resolve(Response.json({ message: "cannot merge" }, { status: 405 })));
      vi.stubGlobal("fetch", send);
      expect(await sendApprovedWrite("installation", r, {
        credential: "installation", account: 77, started: Date.now(), until: Date.now() + 30_000,
      })).toMatchObject({ state: "refused", status: 405 });
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
  it.each(["same", "head", "base", "source repository", "method disabled", "protected", "draft"])(
    "rechecks merge inputs and eligibility: %s",
    async (mode) => {
      const frozen = await freezeWrite(api(), repo, 33, 7, { kind: "merge", method: "squash" });
      expect("ok" in frozen).toBe(true);
      const p = pull();
      if (mode === "head") p.head.sha = base;
      if (mode === "base") p.base.sha = head;
      if (mode === "protected") p.mergeable = false;
      if (mode === "draft") p.draft = true;
      if (mode === "source repository") p.head.repo.id = 90;
      const get = async (path: string) =>
        path === "/repos/" + repo && mode === "method disabled"
          ? { status: 200, body: { id: 33, full_name: repo, allow_squash_merge: false } }
          : api(p)(path);
      expect(await targetStands(get, request(frozen.ok!))).toBe(mode === "same");
    },
  );
  it("treats a permission 403 on merge as terminal even with quota headers", async () => {
    const r = request((await freezeWrite(api(), repo, 33, 7, {kind:"merge",method:"squash"})).ok!);
    vi.stubGlobal("fetch", async () => Response.json({message:"Resource not accessible by integration"},
      {status:403,headers:{"retry-after":"1","x-ratelimit-remaining":"0"}}));
    expect(await sendApprovedWrite("fixture",r,{credential:"installation",account:77,started:Date.now(),until:Date.now()+30_000}))
      .toMatchObject({state:"refused",status:403});
  });
  it.each([429, 403])("defers an approved write until GitHub's rate limit clears (%i)", async status => {
    const r = request((await freezeWrite(api(), repo, 33, 7, {kind: "merge", method: "squash"})).ok!);
    const at = Date.now();
    vi.stubGlobal("fetch", async () => Response.json({message: "rate limit exceeded"}, {status, headers: {"retry-after": "90"}}));
    const result = await sendApprovedWrite("fixture", r, {credential:"installation",account:77,started:at,until:at+30_000});
    expect(result).toMatchObject({state: "not_sent", status});
    expect(result).toHaveProperty("retryAt", expect.any(Number));
    expect((result as {retryAt: number}).retryAt).toBeGreaterThanOrEqual(at + 90_000);
  });
  it.each(["protected", "success", "lost but ours", "lost and manual", "two events"])(
    "merge response and readback: %s",
    async (mode) => {
      const p = pull(),
        r = request(
          (await freezeWrite(api(), repo, 33, 7, { kind: "merge", method: "squash" })).ok!,
        );
      const at = Date.now();
      let writes = 0;
      vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
        const url = new URL(String(input)),
          path = url.pathname;
        if (init?.method === "PUT") {
          expect(path).toBe("/repos/" + repo + "/pulls/7/merge");
          expect(JSON.parse(String(init.body))).toEqual({ sha: head, merge_method: "squash" });
          writes++;
          expect(new Headers(init.headers).get("authorization")).toBe("Bearer repo-installation");
          if (mode === "protected") return Response.json({ message: "protected" }, { status: 405 });
          if (mode === "success") return Response.json({ merged: true, sha: commit });
          throw new Error("connection lost after send");
        }
        const who = mode === "lost and manual" ? 999 : 77,
          date = new Date(at).toISOString();
        if (path === "/repos/" + repo) return Response.json({ id: 33, full_name: repo });
        if (path.endsWith("/timeline")) {
          const event = {
            event: "merged",
            actor: { id: who },
            created_at: date,
            commit_id: commit,
          };
          return Response.json(mode === "two events" ? [event, event] : [event]);
        }
        return Response.json({
          ...p,
          state: "closed",
          merged: true,
          merged_by: { id: who },
          merged_at: date,
          merge_commit_sha: commit,
        });
      });
      let accepted = false;
      const result = await sendApprovedWrite("repo-installation", r, {
        credential: "installation",
        account: 77,
        started: at,
        until: at + 30000,
      }, undefined, undefined, () => { accepted = true; });
      expect(accepted).toBe(mode === "success");
      expect(writes).toBe(1);
      expect(result.state).toBe(
        mode === "protected"
          ? "refused"
          : mode === "success" || mode === "lost but ours"
            ? "done"
            : "reached",
      );
    },
  );
});

describe("Feishu github_api to personal issue close", () => {
  beforeEach(setupGithubWorld);
  it.each(["current","writer removed","restricted reply"])("checks the personal grant after the card and before send: %s", async (mode) => {
    const person = someone();
    world.repos.get(PUBLIC)!.members.push(person.account);
    const alone = await authorised(person),
      old = globalThis.fetch;
    let parent: string | undefined;
    if (mode === "restricted reply") {
      const words = "Private triage notes. https://github.com/" + PUBLIC + "/issues/41";
      model.replies([call("send_message", { text: words, notify: null })], [say("")]);
      await alone.saysViaFeishu("进展如何？");
      const [answer] = await rowsOf(alone.stub, "SELECT outbox_id, receipt_subject FROM said ORDER BY outbox_id DESC LIMIT 1");
      await rowsOf(alone.stub, "UPDATE said SET restricted=1 WHERE outbox_id=?", answer.outbox_id);
      parent = String(answer.receipt_subject).slice("feishu:message:".length);
      world.received.set(parent, { message_id: parent, msg_type: "text", create_time: "1000", update_time: "1000", updated: false,
        mentions: [], body: { content: JSON.stringify({ text: words }) } });
    }
    let closed = false,
      patches = 0,
      asked = 0;
    const repository = world.repos.get(PUBLIC)!;
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input)),
        body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.host === "model.test" && body?.text?.format?.name === "requested_github_operation") {
        asked++;
        if (parent) {
          const intent = JSON.parse(body.input[0].content);
          expect(intent.current).toEqual(["请关闭这个 issue"]);
          expect(intent.pointed).toHaveLength(1);
          expect(intent.pointed[0]).toContain("https://github.com/" + PUBLIC + "/issues/41");
          expect(intent.pointed[0]).not.toContain("Private triage notes");
        }
        return Response.json({
          status: "completed",
          output: [say(JSON.stringify({ requested: true }))],
        });
      }
      if (url.host === "api.github.com") {
        const auth = new Headers(init?.headers).get("authorization")?.replace(/^Bearer /, "");
        if (url.pathname === "/repos/" + PUBLIC && !auth)
          return Response.json({ id: repository.id, full_name: PUBLIC, private: false });
        if (url.pathname === "/repos/" + PUBLIC + "/issues/41") {
          if (init?.method === "PATCH") {
            expect(world.tokens.get(auth!)?.account).toBe(person.account);
            expect(body).toEqual({ state: "closed" });
            patches++;
            closed = true;
          }
          return Response.json({ id: 1641, number: 41, title: "清理测试 issue", state: closed ? "closed" : "open" });
        }
        if (url.pathname.endsWith("/issues/41/timeline"))
          return Response.json([
            {
              event: "closed",
              actor: { id: person.account },
              created_at: new Date().toISOString(),
            },
          ]);
      }
      return old(input, init);
    });
    model.replies(
      [
        call("github_api", {
          method: "PATCH",
          repo: PUBLIC,
          path: "/repos/" + PUBLIC + "/issues/41",
          body: JSON.stringify({ state: "closed" }),
        }),
      ],
      [say("")],
    );
    await alone.saysViaFeishu(parent ? "请关闭这个 issue" : "请关闭 " + PUBLIC + "#41 这个 issue", parent);
    const originals = await rowsOf(
      alone.stub,
      "SELECT idem,receipt,ask,status FROM outbox WHERE idem LIKE 'gh-op:%' AND ask IS NOT NULL",
    );
    expect(asked).toBe(1);
    expect(originals).toHaveLength(1);
    expect(originals[0].status).toBe("sent");
    const ask = JSON.parse(originals[0].ask);
    expect(ask.detail).toContain(PUBLIC + " #41 · 清理测试 issue");
    expect(ask.detail).toContain("操作：关闭 Issue");
    expect(ask.detail).toContain("执行账号：@user" + person.account);
    expect(ask.detail).not.toContain("gh-op:");
    expect(ask.detail).not.toContain("ID 1641");
    expect(ask.detail).not.toContain("个人账号 " + person.account);
    const toolOut = (modelCalls.at(-1)?.input as any[] | undefined)
      ?.filter((i) => i.type === "function_call_output")
      .map((i) => JSON.parse(i.output));
    expect(toolOut?.at(-1)).toMatchObject({
      state: "pending_approval",
      told_requester: true,
      note: expect.stringContaining("Do not send another message"),
    });
    const posted = JSON.parse(originals[0].receipt).subject.slice("feishu:message:".length);
    expect(patches).toBe(0);
    const action = {
      header: { event_type: "card.action.trigger", event_id: "close_41", tenant_key: ORG },
      event: {
        operator: { tenant_key: ORG, open_id: person.openId },
        action: {
          value: { aoa: "github_operation", decision: "approve", q: originals[0].idem, to: "user" },
        },
        context: { open_chat_id: "oc_" + person.openId, open_message_id: posted },
      },
    };
    expect(((await receiveFeishu(env as any, APP, action)) as any).toast.content).toContain("同意");
    if(mode==="writer removed")repository.members=repository.members.filter(account=>account!==person.account);
    const brain = (env as any).BRAIN.getByName(TENANT + ":repo:" + PUBLIC);
    await wake(brain);
    await wake(brain);
    await rest(alone.stub);
    expect(patches).toBe(mode!=="writer removed"?1:0);
    expect(
      (
        await rowsOf(
          brain,
          "SELECT result FROM github_operation_jobs WHERE id=?",
          originals[0].idem,
        )
      )[0].result,
    ).toContain(mode!=="writer removed"?'"state":"done"':'"state":"refused"');
    await receiveFeishu(env as any, APP, action);
    await wake(brain);
    expect(patches).toBe(mode!=="writer removed"?1:0);
  });
});

describe("GitHub writer approval executes a merge with the frozen installation", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation("317");
  it.each(["approved", "permission removed", "moved base"])("%s", async (mode) => {
    const person = someone(),
      alone = person.at(),
      old = globalThis.fetch;
    const repoId = world.repos.get(PUBLIC)!.id,
      number = 71,
      url = "https://api.github.com/repos/" + PUBLIC + "/issues/" + number;
    const p = {
      ...pull(),
      id: 1771,
      number,
      base: { ...pull().base, repo: { id: repoId } },
      head: { ...pull().head, repo: { id: repoId } },
    };
    const comments: any[] = [];
    const use = new Map<string, any>();
    let writes = 0,
      writer = true;
    const raw = (id: number, body: string, bot: boolean) => ({
      id,
      node_id: "node" + id,
      body,
      issue_url: url,
      user: {
        id: bot ? 400 : 91,
        login: bot ? "repo-app[bot]" : "writer",
        type: bot ? "Bot" : "User",
      },
      ...(bot ? { performed_via_github_app: { id: 4242 } } : {}),
      created_at: new Date().toISOString(),
    });
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input)),
        method = init?.method ?? "GET",
        body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (
        u.host === "model.test" &&
        ["requested_github_operation", "github_operation_reply"].includes(body?.text?.format?.name)
      )
        return Response.json({
          status: "completed",
          output: [
            say(
              JSON.stringify(
                body.text.format.name === "requested_github_operation"
                  ? { requested: true }
                  : { decision: "approve" },
              ),
            ),
          ],
        });
      if (u.host === "api.github.com") {
        const at = "/repos/" + PUBLIC,
          auth = new Headers(init?.headers).get("authorization")?.slice(7);
        if (u.pathname.endsWith("/access_tokens") && method === "POST") {
          expect(body.repositories).toEqual([PUBLIC.split("/")[1]]);
          const token = "installation-" + use.size;
          use.set(token, body.permissions);
          return Response.json(
            {
              token,
              expires_at: new Date(Date.now() + 3600000).toISOString(),
              repositories: [{ id: repoId, full_name: PUBLIC, private: false }],
            },
            { status: 201 },
          );
        }
        if (u.pathname === at)
          return Response.json({ id: repoId, full_name: PUBLIC, private: false });
        if (u.pathname === at + "/pulls/" + number) return Response.json(p);
        if (u.pathname === at + "/pulls/" + number + "/merge") {
          expect(method).toBe("PUT");
          expect(use.get(auth!)).toEqual({ contents: "write", pull_requests: "read" });
          expect(body).toEqual({ sha: head, merge_method: "squash" });
          writes++;
          return Response.json({ merged: true, sha: commit });
        }
        if (u.pathname === at + "/issues/" + number + "/comments") {
          if (method === "POST") {
            expect(use.get(auth!)?.pull_requests).toBe("write");
            comments.push(raw(1100, body.body, true));
            return Response.json(comments[0], { status: 201 });
          }
          return Response.json(comments);
        }
        if (u.pathname === at + "/collaborators/writer/permission")
          return Response.json({ user: { id: 91 }, permission: writer ? "write" : "read" });
        if (u.pathname.startsWith(at + "/issues/comments/"))
          return Response.json(comments.find((c) => c.id === Number(u.pathname.split("/").at(-1))));
        if (u.pathname === "/graphql")
          return Response.json({
            data: {
              node: { id: body.variables.id, lastEditedAt: null, includesCreatedEdit: false },
            },
          });
      }
      return old(input, init);
    });
    model.replies(
      [
        call("github_api", {
          method: "PUT",
          repo: PUBLIC,
          path: "/repos/" + PUBLIC + "/pulls/71/merge",
          body: JSON.stringify({ merge_method: "squash" }),
        }),
      ],
      [say("")],
    );
    await alone.saysViaFeishu("请用 squash 合并 " + PUBLIC + "#71");
    expect(comments).toHaveLength(1);
    expect(writes).toBe(0);
    const ghToolOut = (modelCalls.at(-1)?.input as any[] | undefined)
      ?.filter((i) => i.type === "function_call_output")
      .map((i) => JSON.parse(i.output));
    expect(ghToolOut).toEqual([
      expect.objectContaining({
        state: "pending_approval",
        approval_channel: "github",
      }),
    ]);
    expect(ghToolOut?.[0].told_requester).toBeUndefined();
    const question = /gh-op:[a-f0-9]{64}/.exec(comments[0].body)![0];
    comments.push(raw(1101, "同意", false));
    const event = {
      action: "created",
      installation: { id: 317 },
      repository: { id: repoId, full_name: PUBLIC },
      issue: { number, pull_request: {} },
      comment: comments[1],
      sender: comments[1].user,
    };
    const payload = JSON.stringify(event),
      secret = "unit-github-hook";
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = Array.from(
      new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    const webhook = new Request("https://unit.test/v1/github/webhook", {
      method: "POST",
      headers: { "x-github-event": "issue_comment", "x-hub-signature-256": "sha256=" + sig },
      body: payload,
    });
    expect(
      (await handleGithubWebhook(webhook, { ...env, GITHUB_WEBHOOK_SECRET: secret } as any)).status,
    ).toBe(202);
    const brain = (env as any).BRAIN.getByName(TENANT + ":repo:" + PUBLIC);
    expect(await brain.githubOperationPhase(question)).toBe("approved");
    if (mode === "permission removed") writer = false;
    if (mode === "moved base") p.base.sha = head;
    await wake(brain);
    await wake(brain);
    expect(writes).toBe(mode === "approved" ? 1 : 0);
    if (mode === "approved")
      expect(
        (await rowsOf(brain, "SELECT result FROM github_operation_jobs WHERE id=?", question))[0]
          .result,
      ).toContain(commit);
  });
});
