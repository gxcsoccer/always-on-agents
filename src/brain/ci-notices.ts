import { deliverCiNotice } from "../connectors/github";
import { stopped } from "./ci-controls";
import { registry, type CiDestination } from "../registry";
import { parseScope } from "../events";
import type { Env } from "../env";
import type { BrainStore, Row } from "./store";
import { ciChatStanding, ciChatTarget } from "../connectors/github-ci-chat";
import { ticketUrl } from "../connectors/github-ci-visit";
import { ciRepairRollout } from "../connectors/github-ci-config";
import { ciRollout } from "../connectors/github-ci-rollout";
import { ciPull } from "../connectors/github-ci-events";
import { githubTokenFor } from "../connectors/github-app";
import { getWith } from "../connectors/github-reviewers";
import { deliverFeishu, plainCard } from "../connectors/feishu";
import { API, tenantAccessToken } from "../connectors/feishu-api";
import type { Invitation } from "../connectors/types";
import { nextWithin } from "../watch-hours";

export type CiRoute = { number: number; since: number; dest: CiDestination };
const placeOf = (d: CiDestination) => JSON.stringify([d.scope, d.app, d.thread ?? ""]);
export function queueCiCards(
  db: BrainStore,
  work: Row,
  number: number,
  state: string,
  version: number,
  routes: CiRoute[],
  started: number,
  now: number,
) {
  for (const { dest, since, number: pr } of routes) {
    if (!pr && since > started) continue;
    const place = placeOf(dest);
    const id = JSON.stringify([db.scopeName(), work.repo_id, work.epoch, number, work.head, place]);
    db.sql.exec(
      `INSERT INTO ci_cards(id,repo_id,epoch,number,head,place,state,version,due) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET state=excluded.state,version=excluded.version,due=excluded.due WHERE ci_cards.version<excluded.version`,
      id,
      work.repo_id,
      work.epoch,
      number,
      work.head,
      place,
      state,
      version * 1_000_000,
      now,
    );
  }
}

export async function flushCiPrNotice(db: BrainStore, env: Env, now: number) {
  const row = db.rows("SELECT * FROM ci_pr_notices WHERE due<=? ORDER BY due LIMIT 1", now)[0];
  if (!row) return;
  const { id: repo, tenant } = db.scope(),
    key = [row.repo_id, row.epoch, row.number, row.head, row.version];
  let ownedDue = row.due;
  const setDue = (at: number | null) => {
    const changed = db.rows("UPDATE ci_pr_notices SET due=? WHERE repo_id=? AND epoch=? AND number=? AND head=? AND version=? AND due=? RETURNING 1", at, ...key, ownedDue).length > 0;
    if (changed) ownedDue = at;
    return changed;
  };
  const current = () =>
    ciRollout(env, tenant, repo, row.repo_id)?.epoch === row.epoch &&
    !stopped(db, row.repo_id, row.number) &&
    db.rows("SELECT 1 FROM ci_rounds WHERE repo_id=? AND epoch=? AND number=? AND head=? AND version=? AND state=?", ...key, row.state)
      .length > 0;
  if (!current()) {
    setDue(null);
    return;
  }
  if (!setDue(now + 300_000)) return;
  try {
    if (
      await deliverCiNotice(
        env,
        tenant,
        repo,
        {
          id: row.repo_id,
          epoch: row.epoch,
          number: row.number,
          head: row.head,
          version: row.version,
          state: row.state,
          created: row.created,
        },
        () => current() && Date.now() < ownedDue &&
          !db.rows("SELECT 1 FROM ci_control_words WHERE repo_id=? AND number=? AND due IS NOT NULL LIMIT 1", row.repo_id, row.number).length &&
          setDue(Date.now() + 300_000),
      )
    )
      setDue(null);
    else if (!current()) setDue(null);
  } catch {
    /* Retry with the same marker after a lost receipt. */
  }
}

/** Durable, state-replacing outbox. After an uncertain initial send, reuse the same Feishu UUID only within its deduplication window. */
export async function flushCiCard(db: BrainStore, env: Env, now: number) {
  const row = db.rows(
    "SELECT c.*,r.started FROM ci_cards c JOIN ci_rounds r USING(repo_id,epoch,number,head) WHERE c.due<=? ORDER BY c.due LIMIT 1",
    now,
  )[0];
  if (!row) return;
  const { tenant, id: repo } = db.scope();
  const set = (due: number | null) => db.sql.exec("UPDATE ci_cards SET due=? WHERE id=? AND version=?", due, row.id, row.version);
  set(now + 60_000);
  if (ciRollout(env, tenant, repo, row.repo_id)?.epoch !== row.epoch) {
    set(null);
    return;
  }
  async function eligible() {
    const routes = await registry(env).ciDestinations(tenant, row.repo_id, row.number);
    return routes.filter((r) => placeOf(r.dest) === row.place && (r.number || r.since <= row.started)).sort((a, b) => b.number - a.number);
  }
  let dest: CiDestination | undefined,
    waiting = false,
    privatePage: string | undefined;
  for (const r of await eligible()) {
    const allowed = await ciChatStanding(env, tenant, repo, row.repo_id, r.dest, Boolean(r.number));
    if (allowed === "later") {
      waiting = true;
      continue;
    }
    if (allowed === "gone") continue;
    if (r.number && r.dest.ticket && parseScope(r.dest.scope).kind === "user") {
      if (ciRepairRollout(env, tenant, repo, row.repo_id)?.epoch !== row.epoch) continue;
      const ticket = await registry(env).ciTicket(r.dest.ticket);
      if (
        !ticket?.confirmed ||
        ticket.spec.repoId !== row.repo_id ||
        ticket.spec.number !== row.number ||
        ticket.spec.dest.scope !== r.dest.scope
      )
        continue;
      privatePage = ticketUrl(env, r.dest.ticket);
      if (!privatePage) continue;
    } else if (allowed !== "visible") continue;
    if (!r.number) {
      const at = nextWithin(now, await registry(env).watchHours(tenant));
      if (at > now) {
        set(at);
        return;
      }
    }
    dest = r.dest;
    break;
  }
  if (!dest) {
    if (!waiting) set(null);
    return;
  }
  const token = await githubTokenFor(env, tenant, repo, "pulls", undefined, row.repo_id);
  const got = await getWith(token?.token)("/repos/" + repo + "/pulls/" + row.number);
  if (got === "unreachable" || (got.status !== 200 && got.status !== 404 && got.status !== 410)) return;
  const p = ciPull(got.body, row.repo_id);
  if (got.status !== 200 || !p || p.head !== row.head || p.number !== row.number) {
    set(null);
    return;
  }
  if (!(await eligible()).some((r) => JSON.stringify(r.dest) === JSON.stringify(dest))) return;
  if (!db.rows("SELECT 1 FROM ci_cards WHERE id=? AND version=?", row.id, row.version).length) return;
  const question =
    row.state === "approval"
      ? db.rows(
          "SELECT id FROM ci_proposals WHERE repo_id=? AND number=? AND old_sha=? AND state='open'",
          row.repo_id,
          row.number,
          row.head,
        )[0]?.id
      : undefined;
  const bind = async (receipt: string) => {
    if (question && dest) await registry(env).bindCiCard(tenant, dest, receipt, db.scopeName(), question);
  };
  const card: Invitation = {
    title: "PR #" + row.number + " · CI",
    text:
      repo +
      " · " +
      row.head.slice(0, 12) +
      "\n" +
      ({
        approval: "修复已准备好，请有写权限的人在 PR 上确认。要否决，请回复这张卡片。",
        veto: "已否决这次推送。",
        failed: "检查失败",
        verifying: "正在核对检查",
        recovered: "已核实原失败项和预期检查通过",
      }[row.state as string] ?? "正在跟进"),
    action: { label: "查看 PR", url: "https://github.com/" + repo + "/pull/" + row.number },
  };
  if (privatePage) {
    card.title = "CI 跟进";
    card.text = "你交办的 CI 跟进有新进展。";
    card.action = { label: "核验后查看", url: privatePage };
  }
  const target = ciChatTarget(dest);
  if (row.receipt) {
    const id = /^feishu:message:([\w-]{1,100})$/.exec(row.receipt)?.[1];
    if (!id) {
      set(null);
      return;
    }
    const appToken = await tenantAccessToken(env, dest.app);
    const result = await fetch(API + "/im/v1/messages/" + id, {
      method: "PATCH",
      headers: { authorization: "Bearer " + appToken, "content-type": "application/json" },
      body: JSON.stringify({ content: JSON.stringify(plainCard(card)) }),
      signal: AbortSignal.timeout(10_000),
    });
    if (result.ok && ((await result.json()) as { code?: number }).code === 0) {
      await bind(row.receipt);
      set(null);
    }
    return;
  }
  if (row.first_try && now - row.first_try >= 3_600_000) {
    set(null);
    return;
  }
  db.sql.exec("UPDATE ci_cards SET first_try=COALESCE(first_try,?) WHERE id=?", now, row.id);
  const receipt = await deliverFeishu(env, parseScope(dest.scope), target, {
    id: 0,
    idem: "ci-card:" + row.id,
    text: card.text,
    invitation: card,
  });
  if (receipt?.subject) {
    db.sql.exec("UPDATE ci_cards SET receipt=? WHERE id=?", receipt.subject, row.id);
    await bind(receipt.subject);
    set(null);
  }
}
