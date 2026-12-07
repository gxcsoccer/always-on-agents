import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import { BrainStore } from "../src/brain/store";
import { CiPush } from "../src/brain/ci-push";
import { ciComment, validCiPatch, type CiTask } from "../src/connectors/github-ci-approval";
import { say } from "./helpers";
import { Outbound } from "../src/workers/sandbox/outbound";
import type { RefUpdate } from "../src/workers/questions";

const repo = "acme/ci-proof";
function fixture(width: number) {
  const head = "a".repeat(width);
  const target: CiTask = { repo, repoId: 55, number: 1, head, ref: "topic", epoch: "one", fix: true, push: true, automatic: true };
  const patch = { old: head, new: "b".repeat(width), ref: "refs/heads/topic", paths: ["src/ci.ts"], summary: "1 file changed, 1 insertion(+)" };
  return { target, head, patch };
}

const cases = [
  "approved",
  "question check redirected once",
  "question body interrupted once",
  "approved sha256",
  "task ended before question claim",
  "worker ended before question claim",
  "request withdrawn before question claim",
  "head moved before question claim",
  "control arrived before question claim",
  "veto after approval check",
  "head moved after approval check",
  "writer removed after approval check",
  "task ended after approval check",
  "lost question receipt",
  "question visible on retry",
  "question from another app",
  "edited question after 502",
  "different question body",
  "no question after 502",
  "veto after recovery",
  "edited",
  "withdrawn",
  "moved",
  "veto",
  "lost access",
  "unsigned",
  "group only",
  "other patch",
  "intake only",
  "prepare only",
  "stale epoch",
  "disabled before claim",
  "prepared before enabling push",
];
describe("claiming one CI patch", () => {
  it.each([40, 64])("refuses zero, mixed-format and stale commits in %i-digit repair approvals", width => {
    const { target, patch } = fixture(width);
    for (const bad of ["0".repeat(width), "c".repeat(width === 40 ? 64 : 40), patch.new.slice(1)]) {
      expect(validCiPatch(target, { ...patch, new: bad })).toBe(false);
      expect(validCiPatch({ ...target, head: bad }, { ...patch, old: bad })).toBe(false);
    }
    expect(validCiPatch({ ...target, head: patch.new }, patch)).toBe(false);
  });
  it.each(cases)("%s", async (mode) => {
    const { target, head, patch } = fixture(mode === "approved sha256" ? 64 : 40);
    const lostQuestion = ["lost question receipt", "question visible on retry", "question from another app", "edited question after 502",
      "different question body", "no question after 502", "veto after recovery"].includes(mode);
    const allowed = ["approved", "question check redirected once", "question body interrupted once", "approved sha256", "lost question receipt", "question visible on retry"].includes(mode);
    const boundTarget = mode === "prepared before enabling push" ? { ...target, push: false } : target;
    const tenant = "gate-" + cases.indexOf(mode);
    const name = tenant + ":repo:" + repo;
    const reg = (env as any).REGISTRY.getByName("global");
    await reg.createTenant(tenant, tenant);
    const installation = String(2200 + cases.indexOf(mode));
    await reg.linkGithubInstallation(installation, tenant);
    const pair = (await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    )) as CryptoKeyPair;
    const pem =
      "-----BEGIN PRIVATE KEY-----\n" +
      btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey)))) +
      "\n-----END PRIVATE KEY-----";
    const withApp = {
      ...env,
      TASKS: { getByName: () => ({ ciWriteStanding: async () => mode !== "worker ended before question claim" }) },
      GITHUB_CI_FOLLOWUP: JSON.stringify([{ tenant, repo, id: 55, epoch: "one", mode: "on" }]),
      GITHUB_CI_REPAIR:
        mode === "intake only"
          ? undefined
          : JSON.stringify([
              {
                tenant,
                repo,
                id: 55,
                epoch: mode === "stale epoch" ? "previous" : "one",
                stage: mode === "prepare only" ? "prepare" : "push",
              },
            ]),
      GITHUB_APP_ID: "123",
      GITHUB_APP_PRIVATE_KEY: pem,
    } as any;
    const issue = "https://api.github.com/repos/" + repo + "/issues/1";
    const raw = (id: number, body: string, bot = false) => ({
      id,
      node_id: "IC" + id,
      issue_url: issue,
      body,
      performed_via_github_app: bot ? { id: mode === "question from another app" ? 987 : 123 } : null,
      user: { id: bot ? 40 : 41, login: bot ? "aoa[bot]" : "writer", type: bot ? "Bot" : "User" },
    });
    const comments: ReturnType<typeof raw>[] = [];
    let beforeQuestionClaim = () => {};
    let revokedWriter = false;
    let questionRedirected = false;
    let currentHead = head,
      listReads = 0;
    const previous = globalThis.fetch;
    let declared = 0,
      forwarded = 0;
    vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const path = url.pathname;
      if (url.hostname === "github.com" && path === "/" + repo + ".git/git-receive-pack") {
        expect(init?.method).toBe("POST");
        expect(new Headers(init?.headers).get("authorization")).toBe("Basic " + btoa("x-access-token:contents-for-test"));
        forwarded++;
        return new Response("upstream received the pack");
      }
      const payload = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (url.host === "model.test") {
        const last = JSON.parse(payload.input[0].content).reply;
        const decision = last === "推吧" ? "approve" : last === "别推" ? "veto" : "uncertain";
        return Response.json({
          status: "completed",
          output: [say(JSON.stringify({ decision }))],
          usage: { input_tokens: 3, output_tokens: 2 },
        });
      }
      if (path.endsWith("/access_tokens")) {
        if (payload.permissions?.pull_requests === "write") beforeQuestionClaim();
        return Response.json(
          {
            token: "for-this-repo",
            expires_at: new Date(Date.now() + 3600000).toISOString(),
            repositories: [{ id: 55, full_name: repo }],
          },
          { status: 201 },
        );
      }
      if (path === "/graphql") {
        const id = payload.variables.id;
        expect(init?.redirect).toBe("manual");
        // A redirect is no answer about the question: it stays open for the next read.
        if (mode === "question check redirected once" && id === "IC51" && !questionRedirected) {
          questionRedirected = true;
          return new Response(null, { status: 302, headers: { location: "https://api.github.com/elsewhere" } });
        }
        return Response.json({
          data: { node: { id, lastEditedAt: (mode === "edited" && id === "IC52") || (mode === "edited question after 502" && id === "IC51") ? "2026-12-04" : null, includesCreatedEdit: false } },
        });
      }
      if (path.includes("/collaborators/"))
        return Response.json({ permission: mode === "lost access" || revokedWriter ? "read" : "write", user: { id: 41 } });
      if (path.endsWith("/issues/1/comments") && init?.method === "POST") {
        const q = raw(51, payload.body, true);
        if (mode === "different question body") q.body = q.body.replace(patch.new, "c".repeat(40));
        if (mode !== "no question after 502") comments.push(q);
        declared++;
        if (lostQuestion) return new Response("gateway lost the create receipt", { status: 502 });
        return Response.json(q, { status: 201 });
      }
      if (path.endsWith("/issues/1/comments")) {
        listReads++;
        return Response.json(mode === "question visible on retry" && listReads === 1 ? [] : comments);
      }
      if (path.includes("/issues/comments/")) {
        // GitHub answered 200 but the body broke off: no word on the question either way.
        if (mode === "question body interrupted once" && path.endsWith("/51") && !questionRedirected) {
          questionRedirected = true;
          return new Response('{"id": 51, "body": "', { status: 200, headers: { "content-type": "application/json" } });
        }
        return Response.json(comments.find((c) => c.id === Number(path.split("/").pop())) ?? null);
      }
      if (path.endsWith("/pulls/1"))
        return Response.json({
          number: 1,
          state: "open",
          draft: false,
          user: { type: "User" },
          head: { sha: currentHead, repo: { id: 55 }, ref: "topic" },
          base: { repo: { id: 55 } },
        });
      if (path.endsWith("/ci.md")) return Response.json({}, { status: 404 });
      if (path === "/repos/" + repo) return Response.json({ id: 55, default_branch: "main" });
      throw new Error(path);
    });
    try {
      const brain = (env as any).BRAIN.getByName(name);
      await runInDurableObject(brain, async (_i: unknown, s: DurableObjectState) => {
        const db = new BrainStore(s),
          gate = new CiPush(db, withApp, async () => mode !== "request withdrawn before question claim");
        db.sql.exec("INSERT INTO tasks(id,op_id,worker,title,brief,session_key,status,created_at,updated_at) VALUES('t','op','sandbox','CI','','pr:1','running',0,0)");
        db.setMeta("ci_task:t", JSON.stringify(boundTarget));
        db.sql.exec("INSERT INTO ci_rounds VALUES(55,'one',1,?,'failed','[]','[]',0,0,0,1)", head);
        beforeQuestionClaim = () => {
          if (mode === "head moved before question claim") currentHead = "c".repeat(40);
          if (mode === "task ended before question claim") db.sql.exec("UPDATE tasks SET status='cancelled' WHERE id='t'");
          if (mode === "control arrived before question claim") db.sql.exec("INSERT OR IGNORE INTO ci_control_words(key,repo_id,number,action,word,due) VALUES('late-stop',55,1,'created','stop',1)");
        };
        async function answer(held: string, ref: RefUpdate) {
          const claim = () => gate.hold("t", held, boundTarget, { ...patch, ...ref }, "prepare");
          const opened = await claim();
          if (opened.state === "deny") return opened;
          expect(opened.state).toBe("pending");
          if (mode === "control arrived before question claim") return { state: "deny" as const, reason: "still held" };
          expect(declared).toBe(1);
          if (lostQuestion) expect(listReads).toBeGreaterThan(0);
          if (mode === "question visible on retry") {
            expect(db.rows("SELECT state FROM ci_proposals")[0].state).toBe("asking");
            expect((await claim()).state).toBe("pending");
            expect(db.rows("SELECT state FROM ci_proposals")[0].state).toBe("open");
          }
          const a = raw(52, "推吧");
          if (mode === "group only") {
            const question = db.rows("SELECT id FROM ci_proposals")[0].id;
            expect(await gate.chatVeto(question, "推吧", "group-reply")).toBe(false);
          } else comments.push(a);
          if (mode !== "unsigned" && mode !== "group only") gate.comment(55, 1, "created", ciComment(a)!, true);
          if (mode === "withdrawn" || mode === "veto" || mode === "veto after recovery") {
            const b = raw(53, mode === "withdrawn" ? "再看看" : "别推");
            comments.push(b);
            if (mode !== "withdrawn") gate.comment(55, 1, "created", ciComment(b)!, true);
          }
          if (mode === "moved") currentHead = "c".repeat(40);
          if (mode === "disabled before claim") withApp.GITHUB_CI_REPAIR = undefined;
          if (mode === "no question after 502") db.sql.exec("UPDATE ci_proposals SET at=0");
          let first = mode === "other patch" ? await gate.hold("t", held, boundTarget, { ...patch, new: "d".repeat(40) }) : await claim();
          if (mode === "question check redirected once" || mode === "question body interrupted once") {
            // The check that could not be read leaves the question open, not vetoed; the next read approves.
            expect(first.state).toBe("pending");
            expect(db.rows("SELECT state FROM ci_proposals")[0].state).toBe("open");
            db.sql.exec("UPDATE ci_proposals SET check_at=0");
            first = await claim();
          }
          if (mode === "no question after 502") {
            expect(first.state).toBe("deny");
            expect(db.rows("SELECT state FROM ci_proposals")[0].state).toBe("void");
          }
          expect(first.state === "allow").toBe(allowed || mode.includes("after approval check"));
          // End the held test request when the evidence does not approve it.
          return first.state === "pending" ? { state: "deny", reason: "test request ended while pending" } : first;
        }
        const host = {
          outboundMode: () => "ci",
          repository: () => repo,
          publishing: () => ({ branch: target.ref }),
          isActive: () => true,
          pushToken: () => "contents-for-test",
          claimPush: async (held: string, _repo: string, ref: RefUpdate) => {
            if (mode === "task ended after approval check") db.sql.exec("UPDATE tasks SET status='cancelled' WHERE id='t'");
            if (mode === "head moved after approval check") currentHead = "c".repeat(40);
            if (mode === "writer removed after approval check") revokedWriter = true;
            if (mode === "veto after approval check") {
              const veto = raw(53, "别推");
              comments.push(veto);
              gate.comment(55, 1, "created", ciComment(veto)!, true);
            }
            const verdict = await gate.hold("t", held, boundTarget, { ...patch, ...ref }, "claim");
            return verdict.state === "allow" ? { ok: { token: "contents-for-test", attempt: held } } : { not: verdict.reason };
          },
          pushed: () => undefined,
          authorize: (held: string, action: string, resource: string, refs: RefUpdate[]) => {
            expect([action, resource, refs]).toEqual(["git_push", repo, [{ ref: patch.ref, old: patch.old, new: patch.new }]]);
            return answer(held, refs[0]);
          },
        };
        const proxy = new Outbound({ props: { taskId: "t" } } as ExecutionContext<{ taskId: string }>, {
          ...withApp,
          TASKS: { getByName: () => host },
        });
        const line = patch.old + " " + patch.new + " " + patch.ref + "\0report-status\n";
        const packet = (line.length + 4).toString(16).padStart(4, "0") + line + "0000PACK....";
        const send = () =>
          proxy.fetch(new Request("https://github.com/" + repo + ".git/git-receive-pack", { method: "POST", body: packet }));
        expect((await send()).status).toBe(allowed ? 200 : 403);
        if (mode === "question check redirected once" || mode === "question body interrupted once") expect(questionRedirected).toBe(true);
        if (allowed) expect((await send()).status).toBe(403);
        expect(forwarded).toBe(allowed ? 1 : 0);
        expect(declared).toBe(["intake only", "prepare only", "stale epoch", "prepared before enabling push", "task ended before question claim", "control arrived before question claim", "worker ended before question claim", "request withdrawn before question claim", "head moved before question claim"].includes(mode) ? 0 : 1);
      });
    } finally {
      vi.stubGlobal("fetch", previous);
    }
  });
});
