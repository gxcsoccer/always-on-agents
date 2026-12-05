import { registry } from "../registry";
import type { Env } from "../env";
import { parseScope, scopeName, type Target, type InboundEvent } from "../events";
import type { ApprovalQuestion, Receipt } from "../connectors/types";
import { amendFeishu, currentRevisionFeishu } from "../connectors/feishu";
import {
  operationQuestion,
  REASK,
  REASK_AFTER,
  type OperationRequest,
  type OperationDecision,
} from "../connectors/github-operation";
import { standingOfMark } from "./revisions";
import { BrainStore } from "./store";

export interface VerifiedChatInput {
  id?: string;
  event: string;
  parent?: string;
  chat: string;
  app: string;
  org: string;
  person: string;
  session?: string;
  button?: "approve" | "deny";
  words?: string;
  at?: number;
  digest?: string;
  ordinary?: InboundEvent;
}
interface ChatRow {
  id: string;
  repo_brain: string;
  session: string;
  person: string;
  app: string;
  org: string;
  expires: number;
  receipt: string | null;
  target: string;
  ask: string;
  sent_at: number;
}

export class OperationChat {
  constructor(
    readonly store: BrainStore,
    readonly env: Env,
  ) {}
  register(r: OperationRequest, expires: number) {
    const s = this.store,
      o = r.origin;
    if (
      o.brain !== s.scopeName() ||
      !r.personal ||
      expires <= Date.now() ||
      o.target.connector !== "feishu" ||
      o.target.address.app_id !== o.app
    )
      return false;
    const repo = scopeName({ tenant: s.scope().tenant, kind: "repo", id: r.repo });
    const ask: ApprovalQuestion = {
      id: r.id,
      code: r.id.slice(-4).toUpperCase(),
      kind: "github",
      title: "GitHub 操作",
      detail: operationQuestion(r, "feishu"),
      can_approve: true,
    };
    s.transaction(() => {
      s.sql.exec(
        "INSERT OR IGNORE INTO github_operation_chats(id,repo_brain,session,person,app,org,expires) VALUES (?,?,?,?,?,?,?)",
        r.id,
        repo,
        o.session,
        o.person,
        o.app,
        o.org,
        expires,
      );
      s.sql.exec(
        "INSERT OR IGNORE INTO outbox(idem,target,text,next_at,created_at,ask,private) VALUES (?,?,?,?,?,?,1)",
        r.id,
        JSON.stringify(o.target),
        ask.detail,
        Date.now(),
        Date.now(),
        JSON.stringify(ask),
      );
    });
    return true;
  }
  async stands(r: OperationRequest, winner?: OperationDecision) {
    const o = r.origin;
    if (o.brain !== this.store.scopeName() || !o.basis.length) return false;
    // A recall can already be registered while its notification to this conversation is still in flight.
    const recalled = await registry(this.env).recalledOf(o.basis).catch(() => undefined);
    if (!recalled || recalled.length) return false;
    if(o.run && this.store.rows("SELECT 1 FROM inbox WHERE run_id=? AND kind='message' AND (source!='feishu' OR json_extract(principal,'$.id')!=?) LIMIT 1",o.run,o.person).length)return false;
    let sameDestination = false;
    const marks: { subject: string; revision: number; holder: string }[] = [];
    for (const subject of o.basis) {
      const row = this.store.rows<{ data: string; principal: string; reply_to: string }>(
        "SELECT data,principal,reply_to FROM inbox WHERE source='feishu' AND kind='message' AND session_key=? AND source_id=? AND json_extract(principal,'$.kind')='human' AND json_extract(principal,'$.id')=? AND json_extract(principal,'$.explicit')=1",
        o.session,
        subject.slice("feishu:message:".length),
        o.person,
      )[0];
      if (!row?.data || !row.reply_to) return false;
      const data = JSON.parse(row.data);
      const target = JSON.parse(row.reply_to) as Target;
      if (
        Object.keys(target.address).length === Object.keys(o.target.address).length &&
        Object.entries(target.address).every(([k, v]) => o.target.address[k] === v)
      )
        sameDestination = true;
      if (
        data.origin?.app_id !== o.app ||
        data.origin?.tenant_key !== o.org ||
        target.address.app_id !== o.target.address.app_id ||
        target.address.chat_id !== o.target.address.chat_id ||
        target.address.open_id !== o.target.address.open_id
      )
        return false;
      if (data.subject && typeof data.holder === "string")
        marks.push({
          subject: data.subject,
          revision: Number(data.revision ?? 0),
          holder: data.holder,
        });
      const live = await currentRevisionFeishu(this.env, this.store.scope(), { data }, subject);
      if (typeof live !== "object" || live.edited) return false;
    }
    if (winner?.via === "feishu" && !winner.event.startsWith("card:")) {
      const row = this.store.rows<{ digest: string }>(
        "SELECT digest FROM github_operation_words WHERE request=? AND event=?",
        r.id,
        winner.event,
      )[0];
      if (!row) return false;
      const live = await currentRevisionFeishu(
        this.env,
        this.store.scope(),
        {
          data: { origin: { app_id: o.app }, message_id: winner.event, content_digest: row.digest },
        },
        "feishu:message:" + winner.event,
      );
      if (typeof live !== "object" || live.edited) return false;
    }
    if (
      o.task &&
      !(await this.env.BRAIN.getByName(o.brain).delegationLive(o.task, undefined, true))
    )
      return false;
    return sameDestination && marks.every((m) => standingOfMark(this.store, m) === "stands");
  }
  async input(input: VerifiedChatInput): Promise<string> {
    const s = this.store;
    const rows = s.rows<ChatRow>(
      "SELECT c.*,o.receipt,o.target,o.ask,o.sent_at FROM github_operation_chats c JOIN outbox o ON o.idem=c.id WHERE c.app=? AND c.org=? AND c.person=? AND c.expires>? AND o.status='sent' AND (? IS NULL OR c.id=?) AND (? IS NULL OR c.session=?)",
      input.app,
      input.org,
      input.person,
      Date.now(),
      input.id ?? null,
      input.id ?? null,
      input.session ?? null,
      input.session ?? null,
    );
    const matches = rows.filter((row) => {
      if (s.stops.fenced("outbox", row.id)) return false;
      const address = (JSON.parse(row.target) as Target).address;
      if (address.chat_id && address.chat_id !== input.chat) return false;
      if (input.parent)
        return (
          (row.receipt && (JSON.parse(row.receipt) as Receipt).subject === input.parent) ||
          this.store.rows(
            "SELECT 1 FROM outbox WHERE idem=? AND status='sent' AND json_extract(receipt,'$.subject')=?",
            row.id + ":again",
            input.parent,
          ).length === 1
        );
      return !input.button;
    });
    if (!matches.length) return input.button ? "ineligible" : "unrelated";
    if (!input.button && (!input.digest || !Number.isSafeInteger(input.at))) return "unrelated";
    // An unthreaded reply can only answer the one delivered question, before any other conversation.
    const candidates: ChatRow[] = [];
    for (const row of matches) {
      if (!input.button && input.at! < row.sent_at) continue;
      if (!input.parent) {
        if (s.rows("SELECT 1 FROM github_operation_chat_closed WHERE request=?", row.id).length)
          continue;
        const other = s.rows(
          "SELECT 1 FROM inbox WHERE session_key=? AND received_at>? AND kind='message' UNION ALL SELECT 1 FROM outbox WHERE sent_at>? AND idem NOT IN (?,?) AND target=? LIMIT 1",
          row.session,
          row.sent_at,
          row.sent_at,
          row.id,
          row.id + ":again",
          row.target,
        );
        if (other.length) continue;
      }
      candidates.push(row);
    }
    if (candidates.length !== 1) {
      if (candidates.length > 1)
        this.say(
          "github-clarify:" + input.event,
          candidates[0].target,
          "请直接回复对应的审批卡片，或使用卡片上的按钮。",
        );
      return candidates.length > 1 ? "uncertain" : "unrelated";
    }
    const row = candidates[0];
    if (input.digest)
      s.sql.exec(
        "INSERT OR IGNORE INTO github_operation_words(request,event,digest) VALUES (?,?,?)",
        row.id,
        input.event,
        input.digest,
      );
    if (!input.button) {
      const ordinary =
        !input.parent && input.ordinary
          ? { ...input.ordinary, data: { ...input.ordinary.data, content_digest: input.digest } }
          : undefined;
      s.sql.exec(
        "INSERT OR IGNORE INTO github_operation_word_delivery(request,event,unthreaded,ordinary) VALUES (?,?,?,?)",
        row.id,
        input.event,
        input.parent ? 0 : 1,
        ordinary ? JSON.stringify(ordinary) : null,
      );
    }
    const result = await this.env.BRAIN.getByName(row.repo_brain).githubOperationDecision({
      id: row.id,
      event: input.event,
      brain: s.scopeName(),
      session: row.session,
      app: input.app,
      org: input.org,
      person: input.person,
      button: input.button,
      words: input.words,
    });
    if (["closed", "late", "refused"].includes(result))
      s.sql.exec("INSERT OR IGNORE INTO github_operation_chat_closed(request) VALUES (?)", row.id);
    if (!input.button && ["closed", "late", "ineligible"].includes(result)) {
      s.sql.exec(
        "UPDATE github_operation_word_delivery SET unthreaded=-1,ordinary=NULL WHERE request=? AND event=?",
        row.id,
        input.event,
      );
      return input.parent ? result : "unrelated";
    }
    return result;
  }

  async outcome(
    request: string,
    event: string,
    result: string,
    ingest: (e: InboundEvent) => Promise<unknown>,
  ) {
    const s = this.store;
    const row = s.rows<{ target: string; ordinary: string | null; unthreaded: number }>(
      "SELECT o.target,d.ordinary,d.unthreaded FROM github_operation_word_delivery d JOIN outbox o ON o.idem=d.request WHERE d.request=? AND d.event=? AND d.unthreaded>=0",
      request,
      event,
    )[0];
    if (!row) return;
    if (["refused", "late", "closed"].includes(result))
      s.sql.exec("INSERT OR IGNORE INTO github_operation_chat_closed(request) VALUES (?)", request);
    if (
      row.ordinary &&
      row.unthreaded &&
      ["uncertain", "unreadable", "closed", "late"].includes(result)
    ) {
      await ingest(JSON.parse(row.ordinary));
    } else {
      const message =
        result === "approved"
          ? "已记录同意。"
          : result === "refused"
            ? "已记录拒绝。"
            : result === "late"
              ? "操作已被认领，这次决定来晚了。"
              : result === "closed"
                ? "这次审批已经结束。"
                : "请确认是否同意卡片上的这次操作，也可以用按钮。";
      this.say(request + ":decision:" + event, row.target, message);
    }
    s.sql.exec(
      "UPDATE github_operation_word_delivery SET unthreaded=-1,ordinary=NULL WHERE request=? AND event=?",
      request,
      event,
    );
  }

  say(id: string, target: string, text: string) {
    this.store.sql.exec(
      "INSERT OR IGNORE INTO outbox(idem,target,text,next_at,created_at,private) VALUES (?,?,?,?,?,1)",
      id,
      target,
      text,
      Date.now(),
      Date.now(),
    );
  }
  nextWakeAt() {
    return (
      this.store.rows<{ due: number | null }>(
        "SELECT MIN(MIN(c.expires,o.sent_at+?)) AS due FROM github_operation_chats c JOIN outbox o ON o.idem=c.id WHERE c.reminded=0 AND o.sent_at IS NOT NULL",
        REASK_AFTER,
      )[0]?.due ?? null
    );
  }
  async due(now: number, visible?: (id:string)=>Promise<boolean>) {
    this.store.sql.exec(
      "UPDATE github_operation_chats SET reminded=1 WHERE expires<=? AND reminded=0",
      now,
    );
    const due = this.store.rows<ChatRow>(
      "SELECT c.*,o.receipt,o.target,o.ask,o.sent_at FROM github_operation_chats c JOIN outbox o ON o.idem=c.id WHERE c.reminded=0 AND c.expires>? AND o.status='sent' AND o.sent_at<=?",
      now,
      now - REASK_AFTER,
    );
    for (const row of due) {
      const brain = this.env.BRAIN.getByName(row.repo_brain);
      if ((!visible || await visible(row.id)) && (await brain.githubOperationPhase(row.id)) === "pending") {
        let edited = false;
        const receipt = row.receipt && (JSON.parse(row.receipt) as Receipt);
        if (receipt && /^feishu:message:[\w-]{1,100}$/.test(receipt.subject)) {
          const ask: ApprovalQuestion = { ...JSON.parse(row.ask), reminder: REASK };
          try {
            await amendFeishu(
              this.env,
              JSON.parse(row.target),
              receipt,
              ask,
              undefined,
              parseScope(this.store.scopeName()).kind === "chat" ? "chat" : "user",
            );
            edited = true;
          } catch {
            // The checked original destination and stable outbox key are retained across restarts.
          }
        }
        if (!edited && (await brain.githubOperationPhase(row.id)) === "pending")
          this.say(row.id + ":again", row.target, REASK);
      }
      this.store.sql.exec("UPDATE github_operation_chats SET reminded=1 WHERE id=?", row.id);
    }
  }
}
