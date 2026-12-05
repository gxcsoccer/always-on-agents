import type { ApprovalQuestion } from "../connectors/types";
import { canonicalTurnIdSql } from "../brain/turn-runs";
import { resultLead } from "./work-result";
import type { WorkSpan } from "../work-trace";
import { type BrainStore } from "../brain/store";
import { ensureWebTimeline, webSessionKey } from "./history";

// An original request remains an identifiable fallback when a generated title cannot be read.
const projection = `SELECT t.id,t.status,t.worker,t.created_at,t.updated_at,
 (SELECT i.text FROM inbox i JOIN task_run r ON r.run_id=i.run_id WHERE r.task_id=t.id
 AND i.source='web' AND i.kind='message' AND i.session_key=t.session_key AND json_extract(i.principal,'$.id')=t.requested_by
 ORDER BY i.id DESC LIMIT 1) AS request,
 (SELECT i.source_id FROM inbox i JOIN task_run r ON r.run_id=i.run_id WHERE r.task_id=t.id
 AND i.source='web' AND i.kind='message' AND i.session_key=t.session_key AND json_extract(i.principal,'$.id')=t.requested_by
 ORDER BY i.id DESC LIMIT 1) AS message,
 (SELECT json_group_array('a:' || msg.id) FROM outbox msg WHERE msg.status='sent' AND json_extract(msg.target,'$.connector')='web'
 AND json_extract(msg.target,'$.address.session')=t.session_key AND (msg.idem GLOB ('ask:' || t.id || ':*') OR msg.run_id IN
 (SELECT r.run_id FROM task_run r WHERE r.task_id=t.id UNION SELECT i.run_id FROM inbox i WHERE i.source='worker'
 AND i.session_key=t.session_key AND json_extract(i.principal,'$.id')=t.id))) AS replies,
 (SELECT 'a:' || msg.id FROM outbox msg WHERE t.status IN ('succeeded','failed','lost') AND msg.status='sent'
 AND json_extract(msg.target,'$.connector')='web'
 AND json_extract(msg.target,'$.address.session')=t.session_key AND msg.run_id IN
 (SELECT i.run_id FROM inbox i WHERE i.source='worker' AND i.kind IN ('worker.result','worker.failed','worker.lost')
 AND i.session_key=t.session_key AND json_extract(i.principal,'$.id')=t.id)
 ORDER BY msg.sent_at DESC,msg.id DESC LIMIT 1) AS resultMessage,
 o.id AS askRow,o.idem AS askId,o.ask AS question,o.closed AS closed
 FROM tasks t JOIN task_where w ON w.task_id=t.id
 LEFT JOIN outbox o ON o.idem=json_extract(t.pending,'$.ask') AND o.status='sent'
 AND json_extract(o.target,'$.connector')='web' AND json_extract(o.target,'$.address.session')=t.session_key
 WHERE t.session_key=?1 AND t.requested_by=?2 AND json_extract(w.target,'$.connector')='web'
 AND json_extract(w.target,'$.address.session')=t.session_key`;

const stateLabels: Record<string, string> = {
  queued: "排队中",
  dispatching: "正在启动",
  unconfirmed: "等待启动回执",
  running: "进行中",
  needs_input: "待确认",
  succeeded: "已完成",
  failed: "失败",
  cancelled: "已取消",
  lost: "失去联系",
};
const events: Record<string, string> = {
  progress: "进展",
  recovered: "已恢复",
  result: "结果",
  failed: "失败",
  lost: "失去联系",
  needs_input: "请求确认",
  withdrawn: "请求已撤回",
};
interface WorkRow {
  id: string;
  status: string;
  worker: string;
  created_at: number;
  updated_at: number;
  request: string | null;
  message: string | null;
  replies: string;
  resultMessage: string | null;
  askRow: number | null;
  askId: string | null;
  question: string | null;
  closed: string | null;
}
interface WorkStep {
  id: string;
  label: string;
  actor: string;
  at: number;
  text: string;
  summary?: string;
}
function summary(row: WorkRow) {
  return {
    id: row.id,
    title: row.request?.slice(0, 100) || "网页交办的工作",
    state: stateLabels[row.status] ?? row.status,
    author: "你",
    place: "网页私聊",
    worker: row.worker === "sandbox" ? "云端沙盒" : row.worker,
    updatedAt: row.updated_at,
    needsMe: !!row.question && !row.closed && row.status === "needs_input",
    message: row.message ? "p:" + row.message : null,
    replies: JSON.parse(row.replies) as string[],
    resultMessage: row.resultMessage,
    askMessage: row.askRow ? "a:" + row.askRow : null,
  };
}
export function listWorks(s: BrainStore) {
  const ref = s.turns ? ", " + canonicalTurnIdSql("task", "visible.id") + " AS turn_id" : "";
  const rows = s.rows<WorkRow & { turn_id?: string | null }>(
    `SELECT visible.*${ref} FROM (${projection}) visible ORDER BY visible.updated_at DESC,visible.id`,
    webSessionKey, s.scope().id,
  );
  return rows.map(row => row.turn_id === undefined ? summary(row) : {
    ...summary(row), run: row.turn_id ? { turn_id: row.turn_id, scope: s.scopeName() } : null,
  });
}
export function workRow(s: BrainStore, id: string) {
  return s.rows<WorkRow>(projection + " AND t.id=?3", webSessionKey, s.scope().id, id)[0];
}
export function workTitle(s: BrainStore, id: string, fallback: string) {
  return s.rows<{ title: string }>("SELECT title FROM tasks WHERE id=?", id)[0]?.title || fallback;
}
export function decisionFor(row: WorkRow) {
  if (!row.question || row.closed || row.status !== "needs_input" || !row.askId) return null;
  const ask = JSON.parse(row.question) as ApprovalQuestion;
  const detail = [
    ask.detail,
    ask.resource,
    ...(ask.refs ?? []).map((r) => r.ref + " · " + r.old + " → " + r.new),
  ]
    .filter(Boolean)
    .join("\n");
  return { id: row.askId, code: ask.code, question: detail, canApprove: ask.can_approve };
}
export function workDetail(s: BrainStore, row: WorkRow, readOutput: boolean) {
  ensureWebTimeline(s);
  const base = summary(row);
  const steps = s
    .rows<{ seq: number; kind: string; body: string; at: number }>(
      "SELECT seq,kind,body,at FROM (SELECT seq,kind,body,at FROM task_events WHERE task_id=? ORDER BY seq DESC LIMIT 200) ORDER BY seq",
      row.id,
    )
    .map((e): WorkStep => {
      const b = readOutput ? JSON.parse(e.body ?? "{}") : {};
      const value = b.message ?? b.text ?? b.error;
      return {
        id: "e:" + e.seq,
        label: events[e.kind] ?? "进展",
        actor: base.worker,
        at: e.at,
        text:
          readOutput && typeof value === "string"
            ? value.slice(0, 16000)
            : (events[e.kind] ?? "进展"),
      };
    });
  const result = steps.filter((step) => step.label === "结果").at(-1);
  if (readOutput && result && row.resultMessage && row.status === "succeeded") {
    // A delivery can include bookkeeping events. Only another work in the same run makes its attribution ambiguous.
    const report = s.rows<{ text: string }>(
      `SELECT msg.text FROM outbox msg WHERE msg.id=? AND msg.status='sent'
       AND NOT EXISTS (SELECT 1 FROM inbox i WHERE i.run_id=msg.run_id
         AND i.source='worker' AND json_extract(i.principal,'$.id') IS NOT ?)`,
      Number(row.resultMessage.slice(2)),
      row.id,
    )[0];
    if (report?.text) result.summary = resultLead(report.text) || undefined;
  }
  for (const n of s.rows<{ id: string; text: string; at: number }>(
    `SELECT w.id,w.text,w.at FROM web_work_notes w JOIN task_notes n ON n.call_id=w.id
 WHERE w.task_id=? AND n.state='taken' ORDER BY w.at DESC LIMIT 200`,
    row.id,
  ))
    steps.push({ id: n.id, label: "补充", actor: "你", at: n.at, text: n.text });
  const cards = s.rows<{ id: number; idem: string; closed: string | null; at: number }>(
    `SELECT id,idem,closed,coalesce((SELECT at FROM web_card_receipts WHERE outbox_id=outbox.id),sent_at,created_at) AS at FROM outbox
 WHERE idem GLOB ? AND ask IS NOT NULL AND status='sent' AND json_extract(target,'$.connector')='web' AND json_extract(target,'$.address.session')=?`,
    "ask:" + row.id + ":*",
    webSessionKey,
  );
  let submitted = false;
  for (const c of cards) {
    const choice = s.rows<{ text: string; at: number }>(
      "SELECT text,received_at AS at FROM inbox WHERE source='web' AND source_id=?",
      "decision:" + c.idem,
    )[0];
    if (choice) {
      submitted ||= c.idem === row.askId;
      steps.push({
        id: "d:" + c.id,
        label: "决定已提交",
        actor: "你",
        at: choice.at,
        text: choice.text.startsWith("approve ") ? "已提交批准。" : "已提交拒绝。",
      });
    }
    if (c.closed) {
      const fate = JSON.parse(c.closed);
      const label: Record<string, string> = {
        allow: "已批准",
        deny: "已拒绝",
        approved: "已批准",
        denied: "已拒绝",
        refused: "已拒绝",
        unknown: "未收到执行回执",
        withdrawn: "已撤回",
        expired: "已过期",
      };
      steps.push({
        id: "r:" + c.id,
        label: "确认回执",
        actor: "工作台",
        at: c.at,
        text: fate.reason === "turn_stopped" ? "这轮工作已停止，审批已关闭。" : (label[fate.state] ?? "确认已结束。"),
      });
    }
  }
  const ask = readOutput && !submitted ? decisionFor(row) : null;
  return {
    ...base,
    // A generated task title can contain information obtained under a grant.
    // Apply the same output check as for the report, including on later visits.
    title: readOutput ? workTitle(s, row.id, base.title) : base.title,
    createdAt: row.created_at,
    request: row.request ?? base.title,
    steps: steps.sort(
      (a, b) => a.at - b.at || Number(a.label === "结果") - Number(b.label === "结果"),
    ),
    trace: s.rows<WorkSpan>(
      "SELECT id,traceId,name,start,duration,state FROM web_spans WHERE ref IN (?,?) ORDER BY start LIMIT 100",
      row.id,
      row.message,
    ),
    canAdd: row.status === "running" || row.status === "needs_input",
    decision: ask
      ? {
          id: ask.id,
          question: ask.question,
          options: [
            ...(ask.canApprove
              ? [{ id: "allow", label: "批准", key: "A", consequence: "允许执行这一次操作" }]
              : []),
            { id: "deny", label: "拒绝", key: "B", consequence: "拒绝执行这一次操作" },
          ],
        }
      : undefined,
  };
}

export function recordWorkSpan(s: BrainStore, ref: string, span: WorkSpan) {
  ensureWebTimeline(s);
  s.sql.exec(
    "INSERT OR IGNORE INTO web_spans (id,ref,traceId,name,start,duration,state) VALUES (?,?,?,?,?,?,?)",
    span.id,
    ref,
    span.traceId,
    span.name,
    span.start,
    span.duration,
    span.state,
  );
}
