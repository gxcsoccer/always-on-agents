import { evaluatePolicy } from "../connector-policy";
import { currentRevisionFeishu } from "../connectors/feishu";
import { githubWriteMode } from "../connectors/github-dispatch";
import { lowPolicy, type LowDeclaration } from "../connectors/github-write-dispatch";
import type { Holds, Waiting } from "../connectors/types";
import type { Env } from "../env";
import type { Target } from "../events";
import { readTiedDecision } from "./approval";
import type { VerifiedChatInput } from "./github-operation-chat";
import { bindOnceApproval, type ApprovalScope } from "./once-approvals";
import type { BrainStore } from "./store";

const prefix = "github|once|";
const day = 86_400_000;
interface Question {
  id: string; person: string; session: string; app: string; org: string; expires: number;
  decision: string | null; event: string | null; digest: string | null; decided: number | null;
}
export type LowPolicyAnswer = true | Waiting | { error: string };

// Only a direct reply to a delivered question from its original person can become evidence.
export function lowReply(store: BrainStore, input: VerifiedChatInput) {
  if (!input.parent || input.button || !input.event || !input.digest || !input.words || !input.session || !Number.isSafeInteger(input.at)) return;
  const rows = store.rows<Question & { target: string; sent_at: number }>(
    "SELECT q.*,o.target,o.sent_at FROM github_low_questions q JOIN outbox o ON o.idem=q.id WHERE q.app=? AND q.org=? AND q.person=? AND q.session=? AND q.expires>? AND o.status='sent' AND json_extract(o.receipt,'$.subject')=?",
    input.app, input.org, input.person, input.session, Date.now(), input.parent);
  if (rows.length !== 1) return;
  const q = rows[0], { address } = JSON.parse(q.target) as Target;
  if (input.at! < q.sent_at || (address.chat_id && address.chat_id !== input.chat)) return;
  const decision = readTiedDecision(input.words, q.id.slice(-4).toUpperCase());
  if (!decision) return;
  store.sql.exec("UPDATE github_low_questions SET decision=?,event=?,digest=?,decided=? WHERE id=? AND decision IS NULL",
    decision, input.event, input.digest, Date.now(), q.id);
  return q.id;
}

export function lowHolds(store: BrainStore, env: Env, condition: string): Holds {
  const row = store.rows<Question>("SELECT * FROM github_low_questions WHERE id=?", condition)[0];
  if (githubWriteMode(env) !== "github-write" || !row || row.expires <= Date.now() || row.decision === "deny") return { state: "gone", refused: true };
  return row.decision === "allow" ? { state: "holds", since: row.decided! } : { state: "not_yet", again_in_ms: 30000 };
}

export async function checkLowApproval(store: BrainStore, env: Env, target: string | undefined, scope: ApprovalScope,
  tool: LowDeclaration, repo: string, request: Record<string, unknown>): Promise<LowPolicyAnswer> {
  const { ctx, executor, conversation } = scope;
  if (githubWriteMode(env) !== "github-write" || tool.approval.mode !== "once") return { error: "This approval policy is inactive." };
  const ledger = bindOnceApproval(store, scope);
  if (!target || !ledger || executor.kind !== "personalOAuth"
      || tool.key !== scope.tool || tool.revision !== scope.revision || ctx.place !== JSON.stringify([store.scopeName(), conversation]))
    return { error: "The original conversation, tool and GitHub account are required for this approval." };
  const [app, org] = JSON.parse(ctx.entry.realm) as string[];
  const to = JSON.parse(target) as Target;
  if (to.connector !== "feishu" || !app || !org || to.address.app_id !== app ||
      (to.address.open_id && to.address.open_id !== ctx.entry.subject) ||
      (store.scope().kind === "chat" && to.address.chat_id !== store.scope().id)) return { error: "The original chat destination could not be verified." };
  const input = lowPolicy(tool, ctx.event, true);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([scope, request])));
  const id = prefix + Array.from(new Uint8Array(bytes), v => v.toString(16).padStart(2, "0")).join("");
  const row = store.rows<Question>("SELECT * FROM github_low_questions WHERE id=?", id)[0];
  if (row && (row.decision === "deny" || row.expires <= Date.now())) return { error: "This approval was declined or expired." };
  let receipt;
  if (row?.decision === "allow" && row.event && row.digest) {
    const live = await currentRevisionFeishu(env, store.scope(),
      { data: { origin: { app_id: app }, message_id: row.event, content_digest: row.digest } }, "feishu:message:" + row.event);
    if (typeof live !== "object" || live.edited || row.expires <= Date.now()) return { error: "The approval reply could not be verified." };
    receipt = { call: ctx.event, via: "callerReply" as const, as: executor.kind, evidence: row.event };
  }
  const result = evaluatePolicy({ ...input, once: ledger, receipt });
  if (result.decision === "allow") return true;
  if (result.decision === "refuse") return { error: "This tool has no eligible approval route." };
  const now = Date.now(), until = row?.expires ?? now + day;
  const account = store.scope().kind === "user" ? "GitHub 账号 #" + executor.account : "你当前连接的 GitHub 账号";
  const prompt = "是否允许在本次对话中，用" + account + " 在 " + repo + " 使用「" + tool.label["zh-CN"] +
    "」？批准后，同一账号、仓库、工具版本和授权下的后续请求可沿用此次批准。请直接回复这条消息，写“同意”或“拒绝”。";
  store.sql.exec("INSERT OR IGNORE INTO github_low_questions(id,scope,prompt,person,session,app,org,expires) VALUES(?,?,?,?,?,?,?,?)",
    id, ledger.scopeKey, prompt, ctx.entry.subject, conversation, app, org, until);
  return { waiting: { on: "confirmation", subject: id, condition: id, until, githubLowApproval: true, generation: tool.revision, request } };
}

// Called in the same transaction that kept the continuation, after duplicate requests have been resolved.
export function queueLowQuestion(store: BrainStore, condition: string, target: string) {
  if (!condition.startsWith(prefix)) return;
  const now = Date.now();
  store.sql.exec("INSERT OR IGNORE INTO outbox(idem,target,text,next_at,created_at,private) SELECT id,?,prompt,?,?,1 FROM github_low_questions WHERE id=? AND expires>?",
    target, now, now, condition, now);
}

export function sameLowScope(store: BrainStore, first: string, second: string) {
  if (!first?.startsWith(prefix) && !second?.startsWith(prefix)) return true;
  return first === second || store.rows("SELECT 1 FROM github_low_questions a JOIN github_low_questions b USING(scope) WHERE a.id=? AND b.id=?", first, second).length === 1;
}
