// Copied beside each revision's local e2e entry. Only the drill's private config loads
// these subclasses. The alarm clock is driven explicitly to cut over at a pending row.
import "./entry"; // Redirect Feishu and GitHub fetches to the local stand-ins.
import type { Env } from "../src/env";
import { BrainAgent as Brain } from "../src/brain/agent";
import { MIGRATIONS } from "../src/brain/schema";
import { Registry as ProductionRegistry } from "../src/registry";
import { GithubGrant, grantName } from "../src/connectors/github-grant";
export { GithubGrant };

const tenant = "drill";
const chat = "oc_drill";
const scope = tenant + ":chat:" + chat;
const repo = "example/drill";
const who = { tenant, chat_app_id: "cli_drill", tenant_key: "org_e2e", open_id: "ou_drill" };
const dest = { connector: "feishu", app_id: who.chat_app_id, tenant_key: who.tenant_key };
const target = JSON.stringify({ connector: "feishu", address: { app_id: dest.app_id, chat_id: chat } });
const message = { connector: "feishu", app_id: dest.app_id, chat_id: chat };
const session = "chat";
const summaryGroups = ["oc_unsent", "oc_uncertain"];
type DrillEnv = Omit<Env, "BRAIN" | "REGISTRY"> & {
  BRAIN: DurableObjectNamespace<BrainAgent>;
  REGISTRY: DurableObjectNamespace<Registry>;
};

function legacyDelegation(sql: SqlStorage, chatId: string, place: string, created: number) {
  const mark = { subject: "feishu:message:om_set_" + chatId, revision: 0, holder: "as-heard" };
  const origin = { app_id: dest.app_id, tenant_key: who.tenant_key, chat_id: chatId, chat_type: "group", sender_tenant_key: who.tenant_key };
  sql.exec("INSERT INTO revisions(subject, revision, holder) VALUES (?,?,?)", mark.subject, mark.revision, mark.holder);
  return JSON.stringify({
    connector: "feishu",
    person: who.open_id,
    origin,
    place,
    repos: [repo],
    tools: ["github_read"],
    actions: ["read", "say"],
    made_from: [mark],
    created_at: created,
  });
}

export class BrainAgent extends Brain {
  override async alarm() {}
  async wake() {
    await super.alarm();
  }

  seedLegacyRows() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const later = now + 86_400_000;
    sql.exec("INSERT INTO sessions (id,session_key,target,created_at,updated_at) VALUES (?,?,?,?,?)", "s", session, target, now, now);
    sql.exec(
      "INSERT INTO timers(id,due_at,every_s,session_key,note,data,created_at,delegation) VALUES (?,?,?,?,?,?,?,?)",
      "reminder",
      later,
      86400,
      session,
      "请检查 example/drill",
      JSON.stringify({ by: who.open_id }),
      now,
      legacyDelegation(sql, chat, target, now),
    );
    sql.exec("INSERT INTO timer_where(timer_id,target) VALUES (?,?)", "reminder", target);

    // A queued follow-up whose predecessor has just failed. The next wake must explain it.
    for (const [id, status] of [["first", "failed"], ["next", "queued"]]) {
      sql.exec(
        "INSERT INTO tasks(id,op_id,worker,title,brief,session_key,requested_by,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        id,
        "call-" + id,
        "sandbox",
        id,
        "inspect",
        session,
        who.open_id,
        status,
        now,
        now,
      );
    }
    sql.exec("INSERT INTO task_where(task_id,target) VALUES (?,?)", "next", target);
    sql.exec("INSERT INTO task_follows(task_id,from_id) VALUES ('next','first')");
    sql.exec("INSERT INTO task_queued(task_id,options,next_at) VALUES ('next','{}',?)", later);
  }

  seedFinishedSummary(chatId: string, attempted: boolean) {
    // Stop main after a one-shot run completed and before its answer received a delivery receipt.
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const place = JSON.stringify({ connector: "feishu", address: { app_id: dest.app_id, chat_id: chatId } });
    sql.exec("INSERT INTO sessions(id,session_key,target,created_at,updated_at) VALUES ('s',?,?,?,?)", session, place, now, now);
    sql.exec(
      "INSERT INTO timers(id,due_at,session_key,note,status,created_at,delegation) VALUES ('past',?,?,'检查仓库','done',?,?)",
      now,
      session,
      now,
      legacyDelegation(sql, chatId, place, now),
    );
    sql.exec("INSERT INTO timer_where(timer_id,target) VALUES ('past',?)", place);
    sql.exec("INSERT INTO runs(id,session_id,status,steps,started_at,ended_at) VALUES ('run','s','done',2,?,?)", now, now);
    sql.exec(
      "INSERT INTO inbox(source,source_id,kind,session_key,principal,text,status,run_id,received_at) VALUES ('timer',?,'timer',?,?,'检查仓库','done','run',?)",
      "past:" + now,
      session,
      JSON.stringify({ kind: "timer", id: "past", explicit: false }),
      now,
    );
    sql.exec("INSERT INTO run_place(run_id,target) VALUES ('run',?)", place);
    const guard = JSON.stringify([{ connector: "brain", condition: "delegation|past|" + now, generation: 0 }]);
    sql.exec(
      "INSERT INTO outbox(idem,run_id,target,text,guard,started,uncertain,private,authored,next_at,created_at) VALUES ('old-summary','run',?,'private legacy summary',?,?,?,1,1,?,?)",
      place,
      guard,
      Number(attempted),
      Number(attempted),
      now,
      now,
    );
  }

  summaryRow() {
    return this.ctx.storage.sql.exec("SELECT status,text,started,uncertain FROM outbox WHERE idem='old-summary'").one();
  }

  makeDue(what: string) {
    if (what === "task") this.ctx.storage.sql.exec("UPDATE task_queued SET next_at=0 WHERE task_id='next'");
    if (what === "timer") this.ctx.storage.sql.exec("UPDATE timers SET due_at=? WHERE id='reminder'", Date.now());
  }

  async snapshot() {
    const sql = this.ctx.storage.sql;
    return {
      schema: Number(sql.exec("SELECT value FROM meta WHERE key='schema_version'").one().value),
      expected: MIGRATIONS.length,
      timers: await this.timersNamed(["reminder"]),
      delegation: JSON.parse(String(sql.exec("SELECT delegation FROM timers WHERE id='reminder'").one().delegation)),
      tasks: sql.exec("SELECT id,status,result FROM tasks ORDER BY id").toArray(),
      queued: sql.exec("SELECT task_id FROM task_queued").toArray(),
      failures: sql.exec("SELECT text FROM inbox WHERE source_id='next:start'").toArray(),
      out: sql.exec("SELECT idem,text,status,receipt FROM outbox ORDER BY id").toArray(),
    };
  }
}

export class Registry extends ProductionRegistry {
  override async alarm() {}
  async wake() {
    await super.alarm();
  }
  async checkInstallationNow() {
    this.ctx.storage.sql.exec("UPDATE installation_checks SET next_at=0 WHERE installation='7'");
    await super.alarm();
  }
  noticeIds() {
    return this.ctx.storage.sql.exec("SELECT id FROM watch_notices ORDER BY id").toArray();
  }
}

export default {
  async fetch(request: Request, env: DrillEnv) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith("/drill/")) return new Response(null, { status: 404 });
    if (request.method !== "POST" || request.headers.get("authorization") !== "Bearer " + env.ADMIN_KEY) {
      return new Response(null, { status: 403 });
    }
    const brain = env.BRAIN.getByName(scope);
    const registry = env.REGISTRY.getByName("global");
    const grant = env.GITHUB_GRANTS.getByName(await grantName(who));
    const issue = { title: "Upgrade receipt", body: "One issue", repo, repo_id: 3000, private: false };
    if (path === "/drill/seed") {
      await registry.createTenant(tenant, "Upgrade drill");
      await registry.setFeishuApp(tenant, { app_id: dest.app_id, app_secret: "fixture-secret", encrypt_key: "fixture-key" });
      await registry.linkGithubInstallation("7", tenant);
      await registry.linkChatRepo(tenant, chat, "example/legacy");
      await brain.seedLegacyRows();
      const invitation = await grant.invite(who, "https://example.invalid/callback", 1, {
        brain: scope,
        call: "connect",
        text: "connect",
        where: "chat",
      });
      if (typeof invitation !== "object" || !await grant.redeem(invitation.nonce)) throw Error("main failed to redeem the grant invitation");
      const confirm = await grant.hold(invitation.nonce, 1, { access_token: "fixture-person" }, { id: 42, login: "e2e-user42" });
      if (!confirm || await grant.install(invitation.nonce, confirm) !== "done") throw Error("grant not installed");
      await grant.begin(who, "issue", issue, scope);
      const posted = await grant.post("issue", async () => "yes" as const);
      if (typeof posted !== "object" || posted.stage !== "posted") throw Error("main failed to create issue");
      await brain.announce(session, "old", "Message delivered before upgrade", message);
      await brain.wake();
      await brain.announce(session, "pending", "Message queued before upgrade", message);
      for (const group of summaryGroups) {
        await env.BRAIN.getByName(tenant + ":chat:" + group).seedFinishedSummary(group, group === "oc_uncertain");
      }
      await registry.watchRepo(
        tenant,
        chat,
        dest,
        { id: 3000, name: repo },
        { issue: { waiting: { installation: "7", gap: ["issues"], who: ["operator"] } }, pr: { ok: true } },
        who.open_id,
        "watch",
      );
    } else if (path === "/drill/wake") {
      await registry.wake();
      await brain.wake();
      for (const group of summaryGroups) await env.BRAIN.getByName(tenant + ":chat:" + group).wake();
    } else if (path === "/drill/task" || path === "/drill/timer") {
      await brain.makeDue(path.slice("/drill/".length));
      await brain.wake();
    } else if (path === "/drill/replay") {
      await brain.announce(session, "pending", "Message queued before upgrade", message);
      const op = await grant.post("issue", async () => "yes" as const);
      if (typeof op !== "object" || op.stage !== "posted" || op.issue?.number !== 1) throw Error("old issue receipt not reusable");
      await brain.wake();
    } else if (path === "/drill/rollback-write") {
      await brain.announce(session, "rollback", "Message created after rollback", message);
      await brain.wake();
    } else if (path === "/drill/watch-ready") {
      await registry.checkInstallationNow();
      await brain.wake();
    } else if (path !== "/drill/state") return new Response(null, { status: 404 });
    return Response.json({
      summaries: await Promise.all(summaryGroups.map((group) => env.BRAIN.getByName(tenant + ":chat:" + group).summaryRow())),
      brain: await brain.snapshot(),
      watches: await registry.repoWatches(tenant, chat),
      links: await registry.chatRepos(tenant, chat),
      pendingNotices: await registry.noticeIds(),
      grant: await grant.standing(),
      issue: (await grant.op("issue"))?.issue,
    });
  },
};
