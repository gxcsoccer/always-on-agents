import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import {
  APP,
  ORG,
  PUBLIC,
  TENANT,
  authorised,
  consent,
  linkOn,
  loginOf,
  rest,
  registry,
  rowsOf,
  setupGithubWorld,
  someone,
  useGithubInstallation,
  world,
} from "./github-world";
import { handleGithubWebhook } from "../src/connectors/github";
import { receiveFeishu } from "../src/connectors/feishu";
import { call, model, say, task, wake } from "./helpers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  freezeSigned,
  sendSigned,
  signedInput,
  signedReadback,
  signedStands,
  type SignedInput,
} from "../src/connectors/github-signed-commit";
import type { OperationRequest } from "../src/connectors/github-operation";
import { Outbound } from "../src/workers/sandbox/outbound";

const query =
  "mutation Make($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";
const repo = "acme/work",
  branchName = "agent/test",
  repoId = 135;
function input(width = 40): SignedInput {
  return {
    branch: { repositoryNameWithOwner: repo, branchName },
    expectedHeadOid: "a".repeat(width),
    message: { headline: "Publish changes", body: "Approved details" },
    fileChanges: {
      additions: [
        { path: "new.txt", contents: "AAEC" },
        { path: "src/existing.txt", contents: btoa("changed") },
      ],
      deletions: [{ path: "removed.txt" }],
    },
  };
}
function github(
  args: SignedInput,
  id = repoId,
  checkToken = (token: string) => expect(token).toBe("Bearer scoped"),
) {
  const width = args.expectedHeadOid.length,
    oid = (c: string) => c.repeat(width),
    head = oid("a"),
    next = oid("b");
  const files = (path: string, sha: string, mode = "100644") => ({
    path,
    mode,
    type: "blob",
    sha: oid(sha),
  });
  const before = [
    files("src/existing.txt", "1", "100755"),
    files("removed.txt", "2"),
    files("same", "8"),
  ];
  const after = [
    files("src/existing.txt", "3", "100755"),
    files("new.txt", "4"),
    files("same", "8"),
  ];
  const s = {
    current: head,
    writes: 0,
    mode: "ok",
    signature: true as boolean | undefined,
    repo,
    branch: branchName,
  };
  const read = async (path: string) => {
    const base = "/repos/" + s.repo;
    let body: unknown;
    if (path === base) body = { id, full_name: s.repo };
    if (path === base + "/pulls/7")
      body = {
        number: 7,
        state: "open",
        head: { ref: s.branch, sha: s.current, repo: { id } },
        base: { repo: { id } },
      };
    if (path === base + "/git/ref/heads/" + s.branch)
      body = { ref: "refs/heads/" + s.branch, object: { type: "commit", sha: s.current } };
    if (path === base + "/git/commits/" + head) body = { sha: head, tree: { sha: oid("c") } };
    if (path === base + "/git/commits/" + next)
      body = {
        sha: next,
        tree: { sha: oid("d") },
        parents: [{ sha: s.mode === "parent" ? oid("e") : head }],
        verification: { verified: s.signature },
        message: [args.message.headline, args.message.body].filter(Boolean).join("\n\n"),
      };
    const dir = (sha: string) => ({ path: "src", mode: "040000", type: "tree", sha: oid(sha) });
    if (path === base + "/git/trees/" + oid("c"))
      body = {
        sha: oid("c"),
        tree: [...before.filter((f) => !f.path.includes("/")), dir("9")],
        truncated: false,
      };
    if (path === base + "/git/trees/" + oid("d"))
      body = {
        sha: oid("d"),
        tree: [
          ...after.filter((f) => !f.path.includes("/")),
          dir("7"),
          ...(s.mode === "extra" ? [files("other", "6")] : []),
        ],
        truncated: s.mode === "partial",
      };
    if (path === base + "/git/trees/" + oid("9"))
      body = { sha: oid("9"), tree: [files("existing.txt", "1", "100755")], truncated: false };
    if (path === base + "/git/trees/" + oid("7"))
      body = {
        sha: oid("7"),
        tree: [files("existing.txt", "3", s.mode === "mode" ? "100644" : "100755")],
        truncated: false,
      };
    if (path === base + "/git/blobs/" + oid("3"))
      body = {
        sha: oid("3"),
        encoding: "base64",
        size: 7,
        content: btoa(s.mode === "bytes" ? "swapped" : "changed"),
      };
    if (path === base + "/git/blobs/" + oid("4"))
      body = { sha: oid("4"), encoding: "base64", size: 3, content: "AAEC" };
    return { status: body ? 200 : 404, body: body ?? {} };
  };
  const fetch = async (url: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(url, init),
      u = new URL(req.url);
    if (u.host !== "api.github.com") throw new Error("unexpected host");
    if (req.method === "GET") {
      const r = await read(u.pathname + u.search);
      return Response.json(r.body, { status: r.status });
    }
    expect(u.pathname).toBe("/graphql");
    expect(req.method).toBe("POST");
    checkToken(req.headers.get("authorization")!);
    const sent = (await req.json()) as any;
    expect(sent.query).toBe(query.replace("Make", "SignedCommit"));
    expect(sent.variables.input).toEqual(args);
    s.writes++;
    if (s.mode === "rules")
      return Response.json({
        data: { createCommitOnBranch: null },
        errors: [{ type: "FORBIDDEN" }],
      });
    s.current = next;
    if (s.mode === "disconnect") throw new Error("lost response");
    return Response.json({
      data: {
        createCommitOnBranch: {
          commit: { oid: s.mode === "mixed" ? "b".repeat(width === 40 ? 64 : 40) : next },
        },
      },
    });
  };
  return { s, read, fetch, next };
}
const ticket = () => ({
  credential: "personal" as const,
  account: 7,
  started: Date.now(),
  until: Date.now() + 30000,
});
const request = (op: NonNullable<Awaited<ReturnType<typeof freezeSigned>>>) =>
  ({ repo, repoId, number: 7, op }) as OperationRequest;
afterEach(() => vi.unstubAllGlobals());

describe("signed work branch commits", () => {
  it.each(["rate limit exceeded", "Resource not accessible by integration"])("classifies the signed mutation 403: %s", async message => {
    const i = input(), g = github(i), r = request((await freezeSigned(g.read, repoId, 7, i))!);
    const reset = Math.ceil(Date.now() / 1000) + 120;
    vi.stubGlobal("fetch", (url: string, init?: RequestInit) => new URL(url).pathname === "/graphql"
      ? Response.json({message}, {status:403, headers:{
          "x-ratelimit-remaining":"0", "x-ratelimit-reset":String(reset)}})
      : g.fetch(url, init));
    expect(await sendSigned("scoped", r, ticket(), i)).toMatchObject(message === "rate limit exceeded"
      ? {state:"not_sent", status:403, retryAt:reset * 1000} : {state:"refused", status:403});
  });
  it.each([40, 64])("freezes and checks every byte and object at width %i", async (width) => {
    const i = signedInput({ query, operationName: "Make", variables: { input: input(width) } })!;
    const g = github(i),
      op = await freezeSigned(g.read, repoId, 7, i);
    expect(op?.files.map((f) => [f.path, f.action])).toEqual([
      ["new.txt", "add"],
      ["removed.txt", "delete"],
      ["src/existing.txt", "modify"],
    ]);
    const r = request(op!);
    vi.stubGlobal("fetch", g.fetch);
    expect(await sendSigned("scoped", r, ticket(), i)).toMatchObject({
      state: "done",
      oid: g.next,
      signature: "verified",
    });
    expect(g.s.writes).toBe(1);
  });
  it.each([
    "parent",
    "extra",
    "bytes",
    "partial",
    "mode",
    "rules",
    "disconnect",
    "unverified",
    "no signature",
    "mixed",
  ])("reports %s without a second write", async (mode) => {
    const i = input(),
      g = github(i),
      r = request((await freezeSigned(g.read, repoId, 7, i))!);
    g.s.mode = mode;
    if (mode === "unverified") g.s.signature = false;
    if (mode === "no signature") g.s.signature = undefined;
    vi.stubGlobal("fetch", g.fetch);
    const got = await sendSigned("scoped", r, ticket(), i);
    const state =
      mode === "rules"
        ? "refused"
        : ["disconnect", "mixed"].includes(mode)
          ? "reached"
          : ["unverified", "no signature"].includes(mode)
            ? "done"
            : "unknown";
    expect(got.state).toBe(state);
    if (mode === "unverified" || mode === "no signature")
      expect(got.signature).toBe(mode === "unverified" ? "unverified" : "unknown");
    await signedReadback(g.read, r, ticket());
    expect(g.s.writes).toBe(1);
  });
  it.each([
    "bytes",
    "path",
    "title",
    "body",
    "head",
    "branch",
    "repo",
    "pr branch",
    "expired",
    "cancelled after verification",
  ])("changed %s cannot be sent", async (key) => {
    const i = input(),
      g = github(i),
      r = request((await freezeSigned(g.read, repoId, 7, i))!),
      t = ticket();
    if (key === "head") g.s.current = g.next;
    if (key === "bytes") i.fileChanges.additions[0].contents = "AQID";
    if (key === "path") i.fileChanges.additions[0].path = "elsewhere";
    if (key === "title") i.message.headline = "Different";
    if (key === "body") i.message.body = "Different";
    if (key === "branch") i.branch.branchName = "main";
    if (key === "repo") i.branch.repositoryNameWithOwner = "acme/elsewhere";
    if (key === "pr branch") g.s.branch = "another";
    if (key === "expired") t.until = 0;
    vi.stubGlobal("fetch", g.fetch);
    if (key !== "expired" && key !== "cancelled after verification")
      expect(await signedStands(g.read, r, i)).toBe(false);
    expect(
      (await sendSigned("scoped", r, t, i, async () => key !== "cancelled after verification"))
        .state,
    ).toBe("not_sent");
    expect(g.s.writes).toBe(0);
  });
  it.each([
    "other operation",
    "alias",
    "extra field",
    "directive",
    "inline argument",
    "duplicate path",
    "bad encoding",
    "traversal",
    "co-author",
    "actor override",
    "unknown variable",
  ])("rejects %s before preparing", (kind) => {
    const e: any = { query, variables: { input: input() } },
      i = e.variables.input;
    if (kind === "alias")
      e.query = query.replace("createCommitOnBranch(", "alias:createCommitOnBranch(");
    if (kind === "extra field")
      e.query = query.replace(
        "commit { oid } } }",
        "commit { oid } } deleteRef(input:$input) { clientMutationId } }",
      );
    if (kind === "other operation") e.query += " query Q { viewer { login } }";
    if (kind === "directive") e.query = query.replace("{ commit", "@skip(if:true) { commit");
    if (kind === "inline argument") e.query = query.replace("input: $input", "input: {}");
    if (kind === "duplicate path")
      i.fileChanges.deletions[0].path = i.fileChanges.additions[0].path;
    if (kind === "bad encoding") i.fileChanges.additions[0].contents = "123";
    if (kind === "traversal") i.fileChanges.additions[0].path = "../credentials";
    if (kind === "co-author") i.message.body = "Co-authored-by: someone <someone@example.test>";
    if (kind === "actor override") i.author = "writer";
    if (kind === "unknown variable") e.variables.token = "not used";
    expect(signedInput(e)).toBeUndefined();
  });
  it.each(["work", "ci", "review"])("the real sandbox outbound route isolates %s", async (mode) => {
    let proposals = 0;
    const proxy = new Outbound(
      { props: { taskId: "t" } } as any,
      {
        TASKS: {
          getByName: () => ({
            outboundMode: () => mode,
            isActive: () => true,
            observe: () => null,
            prepareSigned: (e: unknown) => {
              proposals++;
              expect(signedInput(e)).toBeDefined();
              return { repoBrain: "acme:repo:acme/work", id: "request" };
            },
          }),
        },
        BRAIN: {
          getByName: () => ({
            githubSignedResult: () => ({
              state: "done",
              oid: "b".repeat(40),
              signature: "verified",
            }),
          }),
        },
        OPENAI_BASE_URL: "https://model.test",
      } as any,
    );
    const response = await proxy.fetch(
      new Request("https://api.github.com/graphql", {
        method: "POST",
        body: JSON.stringify({ query, variables: { input: input() } }),
      }),
    );
    expect(proposals).toBe(mode === "work" ? 1 : 0);
    expect(response.status).toBe(mode === "work" ? 200 : 403);
    if (mode === "work")
      expect(((await response.json()) as any).extensions.signature).toBe("verified");
  });
});

describe("a signed commit from delegated sandbox work", () => {
  beforeEach(setupGithubWorld);
  useGithubInstallation("73");
  it.each([
    "confirm",
    "first grant",
    "task ended during auth",
    "link removed during auth",
    "moved head",
    "other branch",
    "restricted source",
    "timer",
    "GitHub writer",
    "writer revoked",
  ])("binds the approved route and work branch: %s", async (mode) => {
    const person = someone();
    world.repos.get(PUBLIC)!.members.push(person.account);
    const firstGrant = [
      "first grant",
      "task ended during auth",
      "link removed during auth",
    ].includes(mode);
    const room = "oc_signed_" + person.openId;
    if (firstGrant)
      await registry().linkChatRepo(TENANT, room, PUBLIC, {
        repo_id: world.repos.get(PUBLIC)!.id,
        app_id: APP.app_id,
        tenant_key: ORG,
        installation: "73",
      });
    const alone = firstGrant ? person.at(room) : await authorised(person);
    model.replies(
      [
        call("hand_over", {
          worker: "sandbox",
          title: "signed",
          brief: "Update and commit these files on the work branch.",
          continue_from: null,
          repository: "https://github.com/" + PUBLIC,
          publish: ["https://github.com/" + PUBLIC],
          then: null,
        }),
      ],
      [say("")],
    );
    await alone.saysViaFeishu(
      "Please update " + PUBLIC + " and push a signed commit to the work branch.",
    );
    const id = (
      await rowsOf(alone.stub, "SELECT id FROM tasks ORDER BY created_at DESC LIMIT 1")
    )[0]?.id;
    expect(id).toBeTruthy();
    const handoff = (await task(id).calls()).find((entry: any) => entry.method === "start").args;
    expect(handoff.plan.repos[PUBLIC].publish).toBe(true);
    const viaGitHub = mode === "GitHub writer" || mode === "writer revoked";
    const gate = (env as any).GATE_TASKS.getByName(id);
    await runInDurableObject(gate, (_instance: unknown, state: DurableObjectState) =>
      state.storage.kv.put("state", {
        ...handoff,
        id,
        signedAudiences: [PUBLIC],
        token: "test",
        phase: "running",
        created_at: Date.now(),
        cwd: "/workspace/repo",
        branches: { [PUBLIC]: branchName },
        ...(viaGitHub
          ? {
              pulls: {
                [PUBLIC]: {
                  number: 7,
                  url: "https://github.com/" + PUBLIC + "/pull/7",
                  call: "prior",
                },
              },
            }
          : {}),
        timings: {},
        runs: [],
        grants: {},
        asks: 0,
        model_calls: 0,
        out: [],
        out_seq: 0,
        checkpoints_taken: 0,
        recoveries: 0,
        gate_questions: {},
        decisions: {},
        inbox: [],
        checks: [],
      }),
    );
    const original = input(),
      expected = structuredClone(original);
    original.branch.repositoryNameWithOwner = PUBLIC;
    expected.branch.repositoryNameWithOwner = PUBLIC;
    if (handoff.author)
      expected.message.body +=
        "\n\nCo-authored-by: " + handoff.author.name + " <" + handoff.author.email + ">";
    if (firstGrant)
      expected.message.body +=
        "\n\nCo-authored-by: " +
        loginOf(person.account) +
        " <" +
        person.account +
        "+" +
        loginOf(person.account) +
        "@users.noreply.github.com>";
    const installationTokens = new Map<string, any>(),
      comments: any[] = [];
    let writer = true;
    const githubRepoId = world.repos.get(PUBLIC)!.id;
    const g = github(expected, githubRepoId, (token) => {
      if (viaGitHub)
        expect(installationTokens.get(token.slice(7))).toEqual({
          contents: "write",
          pull_requests: "read",
        });
      else expect(world.tokens.get(token.slice(7))?.account).toBe(person.account);
    });
    g.s.repo = PUBLIC;
    const old = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const u = new URL(input instanceof Request ? input.url : String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : null;
      if (viaGitHub) {
        if (u.host === "model.test" && body?.text?.format?.name === "github_operation_reply")
          return Response.json({
            status: "completed",
            output: [say(JSON.stringify({ decision: "approve" }))],
          });
        if (u.host === "api.github.com") {
          if (u.pathname.endsWith("/access_tokens") && init?.method === "POST") {
            expect(body.repositories).toEqual([PUBLIC.split("/")[1]]);
            const token = "install-" + installationTokens.size;
            installationTokens.set(token, body.permissions);
            return Response.json(
              {
                token,
                expires_at: new Date(Date.now() + 3600000).toISOString(),
                repositories: [{ id: githubRepoId, full_name: PUBLIC, private: false }],
              },
              { status: 201 },
            );
          }
          const prefix = "/repos/" + PUBLIC;
          if (
            u.pathname === prefix &&
            installationTokens.has(new Headers(init?.headers).get("authorization")?.slice(7) ?? "")
          )
            return Response.json({ id: githubRepoId, full_name: PUBLIC, private: false });
          if (u.pathname === prefix + "/pulls/7") {
            const read = await g.read(u.pathname);
            return Response.json(read.body);
          }
          if (u.pathname === prefix + "/issues/7/comments") {
            if (init?.method === "POST") {
              expect(
                installationTokens.get(new Headers(init.headers).get("authorization")!.slice(7))
                  ?.pull_requests,
              ).toBe("write");
              comments.push({
                id: 150,
                node_id: "n150",
                body: body.body,
                issue_url: "https://api.github.com" + prefix + "/issues/7",
                user: { id: 400, login: "repo-app[bot]", type: "Bot" },
                performed_via_github_app: { id: 4242 },
                created_at: new Date().toISOString(),
              });
              return Response.json(comments[0], { status: 201 });
            }
            return Response.json(comments);
          }
          if (u.pathname.startsWith(prefix + "/issues/comments/"))
            return Response.json(
              comments.find((c) => c.id === Number(u.pathname.split("/").at(-1))),
            );
          if (u.pathname === prefix + "/collaborators/writer/permission")
            return Response.json({ user: { id: 91 }, permission: writer ? "write" : "read" });
          if (u.pathname === "/graphql" && body?.variables?.id)
            return Response.json({
              data: {
                node: { id: body.variables.id, lastEditedAt: null, includesCreatedEdit: false },
              },
            });
        }
      }
      if (
        u.host === "api.github.com" &&
        (u.pathname.includes("/git/") || u.pathname === "/graphql")
      )
        return g.fetch(input, init);
      return old(input, init);
    });
    if (mode === "timer")
      await rowsOf(
        alone.stub,
        "INSERT INTO task_delegation(task_id,timer_id,made) VALUES (?,?,?)",
        id,
        "timer",
        Date.now(),
      );
    if (mode === "restricted source")
      await gate.noteSignedSource("/repos/" + PUBLIC + "/security-advisories", { repo: PUBLIC });
    if (mode === "other branch") original.branch.branchName = "main";
    const envelope = { query, variables: { input: original } };
    const prepare = await gate.prepareSigned(envelope);
    if (mode === "other branch" || mode === "restricted source" || mode === "timer") {
      expect(prepare.error).toBeTruthy();
      expect(g.s.writes).toBe(0);
      await alone.stub.taskEvent(id, 99, "failed", { error: "finished test" });
      return;
    }
    expect(prepare).toMatchObject({ repoBrain: TENANT + ":repo:" + PUBLIC });
    const rb = (env as any).BRAIN.getByName(prepare.repoBrain);
    await rest(alone.stub);
    if (firstGrant) {
      expect(
        await rowsOf(rb, "SELECT id FROM github_operations WHERE id=?", prepare.id),
      ).toHaveLength(0);
      expect(g.s.writes).toBe(0);
      const url = linkOn(person.onlyIn(room).at(-1));
      if (mode === "link removed during auth")
        await registry().unlinkChatRepo(TENANT, room, PUBLIC);
      if (mode === "task ended during auth") {
        model.replies([say("")]);
        await alone.stub.taskEvent(id, 99, "failed", { error: "ended while waiting" });
        await rest(alone.stub);
      }
      expect((await consent(url, person.account)).status).toBe(200);
      await alone.settle();
      if (mode === "task ended during auth" || mode === "link removed during auth") {
        expect(
          await rowsOf(rb, "SELECT id FROM github_operations WHERE id=?", prepare.id),
        ).toHaveLength(0);
        expect(
          await rowsOf(
            alone.stub,
            "SELECT id FROM outbox WHERE idem LIKE 'settled:%' AND status='sent'",
          ),
        ).toHaveLength(1);
        expect(g.s.writes).toBe(0);
        return;
      }
    }
    const row = (
      await rowsOf(alone.stub, "SELECT receipt FROM outbox WHERE idem=?", prepare.id)
    )[0];
    const message = JSON.parse(row.receipt).subject.slice("feishu:message:".length);
    const stored = JSON.parse(
      (await rowsOf(rb, "SELECT proposal FROM github_operations WHERE id=?", prepare.id))[0]
        .proposal,
    );
    expect(stored.installation).toBe(viaGitHub ? "73" : undefined);
    expect(stored.op.files).toHaveLength(3);
    expect(JSON.stringify(stored)).not.toContain("AAEC");
    expect(g.s.writes).toBe(0);
    const event = {
      header: { event_type: "card.action.trigger", event_id: "signed", tenant_key: ORG },
      event: {
        operator: { tenant_key: ORG, open_id: person.openId },
        action: {
          value: {
            aoa: "github_operation",
            decision: "approve",
            q: prepare.id,
            to: firstGrant ? "chat" : "user",
          },
        },
        context: {
          open_chat_id: firstGrant ? room : "oc_" + person.openId,
          open_message_id: message,
        },
      },
    };
    if (viaGitHub) {
      expect(comments).toHaveLength(1);
      expect(comments[0].body).toContain(prepare.id);
      const reply = {
        id: 151,
        node_id: "n151",
        body: "同意",
        issue_url: comments[0].issue_url,
        user: { id: 91, login: "writer", type: "User" },
        created_at: new Date().toISOString(),
      };
      comments.push(reply);
      const payload = JSON.stringify({
        action: "created",
        installation: { id: 73 },
        repository: { id: githubRepoId, full_name: PUBLIC },
        issue: { number: 7, pull_request: {} },
        comment: reply,
        sender: reply.user,
      });
      const secret = "signed-unit-hook";
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      );
      const signature = [
        ...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))),
      ]
        .map((n) => n.toString(16).padStart(2, "0"))
        .join("");
      const hook = new Request("https://unit.test/v1/github/webhook", {
        method: "POST",
        headers: {
          "x-github-event": "issue_comment",
          "x-hub-signature-256": "sha256=" + signature,
        },
        body: payload,
      });
      expect(
        (await handleGithubWebhook(hook, { ...env, GITHUB_WEBHOOK_SECRET: secret } as any)).status,
      ).toBe(202);
      expect(await rb.githubOperationPhase(prepare.id)).toBe("approved");
      if (mode === "writer revoked") writer = false;
    } else
      expect(((await receiveFeishu(env as any, APP, event)) as any).toast.content).toContain(
        "同意",
      );
    if (mode === "moved head") g.s.current = g.next;
    await wake(rb);
    await wake(rb);
    const proxy = (exports as any).Outbound({ props: { taskId: id } });
    const reply = await proxy.fetch(
      new Request("https://api.github.com/graphql", {
        method: "POST",
        body: JSON.stringify(envelope),
      }),
    );
    const done = mode === "first grant" || mode === "confirm" || mode === "GitHub writer";
    expect(reply.status).toBe(done ? 200 : 403);
    expect(g.s.writes).toBe(done ? 1 : 0);
    if (done) {
      expect((await reply.json()).data.createCommitOnBranch.commit.oid).toBe(g.next);
      const state = await runInDurableObject(gate, (_instance: unknown, s: DurableObjectState) =>
        s.storage.kv.get<any>("state"),
      );
      expect(state.published[PUBLIC]).toMatchObject({ sha: g.next, sure: true });
    }
    await alone.stub.taskEvent(id, 99, "failed", { error: "finished test" });
  });
});
