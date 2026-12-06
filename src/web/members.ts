import { PersonLinks } from "../person-links/store";
import { canManageRole } from "./member-types";
import { gmail } from "./member-types";
import { SESSION_SECONDS, webViewer } from "./accounts";
import type { MemberRole, MemberEntry, MemberDirectory, MemberChange } from "./member-types";
type Result = { directory: MemberDirectory } | { error: string; status: number };
type Actor = { kind: "platform" } | { kind: "session"; hash: string };

export function parseMemberChange(data: Record<string, unknown>): MemberChange | null {
  const { action, id, role } = data;
  if (action === "invite") {
    const email = gmail(data.email);
    return email && (role === "admin" || role === "member") ? { action, email, role } : null;
  }
  if (typeof id !== "string" || !id || id.length > 100) return null;
  if (action === "cancel" || action === "remove") return { action, id };
  return action === "role" && (role === "admin" || role === "member") ? { action, id, role } : null;
}

function audit(
  sql: SqlStorage,
  tenant: string,
  actor: string,
  email: string,
  action: string,
  role: string,
) {
  sql.exec(
    "INSERT INTO web_member_audit (at,tenant,actor,email,action,role) VALUES (?,?,?,?,?,?)",
    Date.now(),
    tenant,
    actor,
    email,
    action,
    role,
  );
}

/** Called only with a verified Google identity (or its still-valid browser session), inside the Registry transaction. */
export function applyInvitations(storage: DurableObjectStorage, sub: string, verifiedEmail: string, now: number) {
  const sql=storage.sql;
  let notify=false;
  const email = gmail(verifiedEmail);
  if (!email) return false;
  const rows = sql
    .exec<{ id: string; tenant: string; role: string }>(
      `SELECT id,tenant,role FROM web_member_invites i WHERE email=? AND expires>?
     AND EXISTS (SELECT 1 FROM web_members m WHERE m.tenant=i.tenant AND m.role='owner')`,
      email,
      now,
    )
    .toArray();
  for (const invite of rows) {
    const existing = sql
      .exec("SELECT 1 FROM web_members WHERE tenant=? AND sub=?", invite.tenant, sub)
      .toArray().length;
    if (!existing) {
      // An invitation can revive membership removed by an older deployment, when identity was not yet detached.
      if (PersonLinks.forgetMembership(storage,invite.tenant,sub,{kind:"system",id:"membership"})) notify=true;
      sql.exec(
        "INSERT INTO web_members (tenant,sub,role,grant_id) VALUES (?,?,?,?)",
        invite.tenant,
        sub,
        invite.role,
        crypto.randomUUID(),
      );
      audit(sql, invite.tenant, sub, email, "joined", invite.role);
    }
    sql.exec("DELETE FROM web_member_invites WHERE id=?", invite.id);
  }
  return notify;
}

export function manageMembers(
  storage: DurableObjectStorage,
  actor: Actor,
  tenant: string,
  change?: MemberChange,
): Result {
  return storage.transactionSync((): Result => {
    const sql = storage.sql;
    const viewer = actor.kind === "session" ? webViewer(sql, actor.hash) : null;
    const role =
      actor.kind === "platform" ? "owner" : viewer?.agents.find((a) => a.id === tenant)?.role;
    if (!role) return { status: 404, error: "找不到这个工作台。" };
    if (!canManageRole(role))
      return { status: 403, error: "只有所有者和管理员可以管理成员。" };
    if (
      !sql.exec("SELECT 1 FROM web_members WHERE tenant=? AND role='owner'", tenant).toArray()
        .length
    )
      return { status: 409, error: "请先完成工作台所有者认领。" };
    const by = viewer?.sub ?? "platform";
    const now = Date.now();
    if (change?.action === "invite") {
      const active = sql
        .exec(
          "SELECT 1 FROM web_members m JOIN web_accounts a ON a.sub=m.sub WHERE m.tenant=? AND lower(a.email)=?",
          tenant,
          change.email,
        )
        .toArray().length;
      if (active) return { status: 409, error: "这个账号已经是成员。" };
      const existing = sql
        .exec<{ role: string; expires: number }>(
          "SELECT role, expires FROM web_member_invites WHERE tenant=? AND email=?",
          tenant,
          change.email,
        )
        .toArray()[0];
      if (existing && existing.expires > now && existing.role !== change.role)
        return { status: 409, error: "已有不同角色的邀请，请先撤回。" };
      if (!existing || existing.expires <= now) {
        sql.exec(
          "INSERT OR REPLACE INTO web_member_invites (id,tenant,email,role,expires) VALUES (?,?,?,?,?)",
          crypto.randomUUID(),
          tenant,
          change.email,
          change.role,
          now + SESSION_SECONDS * 1000,
        );
        audit(sql, tenant, by, change.email, "invited", change.role);
      }
    } else if (change?.action === "cancel") {
      const pending = sql
        .exec<{ email: string; role: string }>(
          "SELECT email,role FROM web_member_invites WHERE tenant=? AND id=? AND expires>?",
          tenant,
          change.id,
          now,
        )
        .toArray()[0];
      if (!pending) return { status: 409, error: "邀请状态已变化，请刷新成员列表。" };
      sql.exec("DELETE FROM web_member_invites WHERE tenant=? AND id=?", tenant, change.id);
      audit(sql, tenant, by, pending.email, "canceled", pending.role);
    } else if (change) {
      // Each grant and role revision has a new id. An old page cannot remove a re-invited member.
      const target = sql
        .exec<{ sub: string; email: string; role: MemberRole }>(
          "SELECT m.sub,a.email,m.role FROM web_members m JOIN web_accounts a ON a.sub=m.sub WHERE m.tenant=? AND coalesce(m.grant_id,a.person)=?",
          tenant,
          change.id,
        )
        .toArray()[0];
      if (!target) return { status: 409, error: "成员状态已变化，请刷新成员列表。" };
      if (target.role === "owner" || (target.role === "admin" && role !== "owner"))
        return { status: 403, error: "当前账号不能更改这位成员。" };
      if (change.action === "remove") {
        PersonLinks.forgetMembership(storage,tenant,target.sub,viewer ? {kind:"web",id:viewer.person} : {kind:"system",id:"platform"});
        sql.exec("DELETE FROM web_members WHERE tenant=? AND sub=?", tenant, target.sub);
        audit(sql, tenant, by, target.email, "removed", target.role);
      } else if (change.action === "role" && target.role !== change.role) {
        sql.exec(
          "UPDATE web_members SET role=?,grant_id=? WHERE tenant=? AND sub=?",
          change.role,
          crypto.randomUUID(),
          tenant,
          target.sub,
        );
        audit(sql, tenant, by, target.email, "role", change.role);
      }
    }
    const entries = sql
      .exec<MemberEntry & Record<string, SqlStorageValue>>(
        `WITH joined AS (
           SELECT sub,at FROM web_membership_audit WHERE tenant=?1 AND action='owner.claimed'
           UNION ALL SELECT actor AS sub,at FROM web_member_audit WHERE tenant=?1 AND action='joined'
         ), latest AS (SELECT sub,max(at) AS at FROM joined GROUP BY sub)
         SELECT coalesce(m.grant_id,a.person) AS id,a.email,m.role,'active' AS state,NULL AS expires,j.at AS joinedAt
         FROM web_members m JOIN web_accounts a ON a.sub=m.sub LEFT JOIN latest j ON j.sub=m.sub WHERE m.tenant=?1
         UNION ALL SELECT id,email,role,'pending',expires,NULL FROM web_member_invites WHERE tenant=?1 AND expires>?2
         ORDER BY state,email`,
        tenant,
        now,
      )
      .toArray();
    return { directory: { entries } };
  });
}
