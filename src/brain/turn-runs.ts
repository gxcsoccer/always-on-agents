import { ownedBy, type ViewerIdentity } from "../person-identity";
import type { Entry } from "../connectors/declarations";
import { privateSessionKey, type InboundEvent, type Scope } from "../events";
import { AS_HEARD } from "./delegation";
import { AOA_DISPOSITION, AOA_NEXT, GEN_AI, nextWords, stepWords } from "../trace-names";
import { canTransition, openOutcome, outcomeReasons, type ReasonCode, type AttemptReceipt, type PanelStep, type StepDetail, type WithheldReason, type RunOutcome, type RunPanel, type Stage, type TurnAuthority } from "../run-panel";

type Turn = {
  id: string; outcome: RunOutcome; reason: ReasonCode; revision: number; started: number; decided: number;
  authority: string; subject: string | null; root_trace: string | null; merged_into: string | null; checkpoint: RunOutcome | null;
  deadline: number | null; ended: number | null; input_ref: number | null;
};
type Span = {
  trace_id: string; span_id: string; stage: Stage; operation: string; started_at: number;
  duration_ms: number | null; status: "active" | "done" | "problem"; outbound_id: string | null;
  receipt: AttemptReceipt["state"] | null; channel: string | null; name: string; attributes: string;
};
const schema = [
  `CREATE TABLE IF NOT EXISTS turn_runs (
    id TEXT PRIMARY KEY, outcome TEXT NOT NULL, reason TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
    started INTEGER NOT NULL, decided INTEGER NOT NULL, authority TEXT NOT NULL, subject TEXT,
    root_trace TEXT, merged_into TEXT, checkpoint TEXT, deadline INTEGER, ended INTEGER, input_ref INTEGER)`,
  `CREATE TABLE IF NOT EXISTS turn_origins (
    kind TEXT NOT NULL, source TEXT NOT NULL, turn TEXT NOT NULL REFERENCES turn_runs(id) ON DELETE CASCADE,
    PRIMARY KEY(kind,source))`,
  `CREATE INDEX IF NOT EXISTS turn_origin_turn ON turn_origins(turn,kind)`,
  `CREATE TABLE IF NOT EXISTS spans (
    trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_span_id TEXT, links TEXT NOT NULL DEFAULT '[]',
    turn_id TEXT NOT NULL REFERENCES turn_runs(id) ON DELETE CASCADE, attempt_key TEXT NOT NULL,
    conversation_ref TEXT, work_ref TEXT, inbound_ref TEXT, outbound_id TEXT, stage TEXT NOT NULL,
    name TEXT NOT NULL, kind TEXT NOT NULL, operation TEXT NOT NULL, started_at INTEGER NOT NULL,
    duration_ms INTEGER, status TEXT NOT NULL, error_type TEXT, attributes TEXT NOT NULL DEFAULT '{}',
    object_refs TEXT NOT NULL DEFAULT '[]', receipt TEXT, channel TEXT,
    PRIMARY KEY(trace_id,span_id), UNIQUE(turn_id,attempt_key))`,
  `CREATE INDEX IF NOT EXISTS spans_turn ON spans(turn_id,started_at)`,
  // What went into and came out of a step, for its technical view. Kept as long as the turn.
  `CREATE TABLE IF NOT EXISTS span_content (
    turn_id TEXT NOT NULL REFERENCES turn_runs(id) ON DELETE CASCADE, attempt_key TEXT NOT NULL,
    part TEXT NOT NULL, body TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(turn_id,attempt_key,part))`,
  // Whether what a run's steps kept may be shown: "clear" once the run ended normally with nothing in it that is
  // not to be read again from here; otherwise why not. A run with no row here has not settled, and shows nothing.
  `CREATE TABLE IF NOT EXISTS span_content_runs (
    run_id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turn_runs(id) ON DELETE CASCADE, state TEXT NOT NULL)`,
  // What a run's model was given rests on (see `heard`): a message by its revision as heard ("mark"), a conversation
  // whose background it may have read ("place"), a delivered answer whose words were shown, by its outbox id ("answer"),
  // or all that was heard here, where it read this place's history ("history").
  `CREATE TABLE IF NOT EXISTS span_content_sources (
    turn_id TEXT NOT NULL REFERENCES turn_runs(id) ON DELETE CASCADE, run_id TEXT NOT NULL, kind TEXT NOT NULL,
    key TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, holder TEXT NOT NULL DEFAULT '', PRIMARY KEY(run_id,kind,key))`,
];
/** One part of one step is kept up to this many characters: a whole conversation sent to the model fits. */
const CONTENT_LIMIT = 400_000;
/** The most of a part read at once. */
export const PART_LIMIT = 64_000;
const PICTURE_NOT_KEPT = "[a picture shown for this turn only; not kept]";
/** A message's revision as it came (see markOf), in SQL over an inbox row `i`: the one its connector gave with it, or
 * the message by its own name, as heard. */
const MARK_KEY = "COALESCE(json_extract(i.data,'$.subject'),i.source||':message:'||i.source_id)";
const MARK_REVISION = "(CASE WHEN json_type(i.data,'$.subject')='text' THEN CAST(COALESCE(json_extract(i.data,'$.revision'),0) AS INTEGER) ELSE 0 END)";
const MARK_HOLDER = `(CASE WHEN json_type(i.data,'$.subject')='text' THEN COALESCE(json_extract(i.data,'$.holder'),'') ELSE '${AS_HEARD}' END)`;
/** The run a step's attempt key names: "model:<run>:<step>:<at>" or "tool:<run>:...". */
const RUN_OF_KEY = "substr(s.attempt_key,instr(s.attempt_key,':')+1,instr(substr(s.attempt_key,instr(s.attempt_key,':')+1),':')-1)";
/** Steps opened by this object and not yet closed: per storage handle, so a fresh object after a
 * restart starts with none, and anything still open in storage then belongs to a vanished attempt. */
const liveSteps = new WeakMap<SqlStorage, Set<string>>();
const hexId = () => crypto.randomUUID().replaceAll("-", "");

const webSession = privateSessionKey("web", {});

export function inputAuthority(e: InboundEvent, scope?: Scope): TurnAuthority {
  const origin = e.data?.origin as Record<string, unknown> | undefined;
  let entry: Entry | null = null;
  if (e.source === "feishu" && e.kind === "message" && e.principal.kind === "human" && e.principal.explicit &&
      !e.principal.unlinked && !e.data?.card && !e.data?.routed_from && !e.data?.about_question &&
      e.reply_to?.connector === "feishu" && typeof origin?.app_id === "string" && origin.app_id === e.reply_to.address.app_id &&
      typeof origin.tenant_key === "string" && origin.tenant_key) {
    entry = { issuer: "feishu", realm: JSON.stringify([origin.app_id, origin.tenant_key]), subject: e.principal.id };
  }
  if (e.source === "web" && scope?.kind === "user" && e.kind === "message" && e.data?.direct === true &&
      e.session_key === webSession && e.reply_to?.connector === "web" && e.reply_to.address.session === webSession &&
      e.principal.kind === "human" && e.principal.explicit && !e.principal.unlinked && e.principal.id === scope.id) {
    entry = {issuer:"web", realm:scope.tenant, subject:scope.id};
  }
  return { kind: e.source === "timer" ? "timer" : e.kind === "message" ? "chat" : "event", entry };
}

// Caller SQL supplies a bound parameter or a column of the row already visible to the viewer.
export function canonicalTurnIdSql(kind: "inbound" | "workflow" | "task", source: string): string {
  return `(SELECT target.id FROM turn_origins origin
    JOIN turn_runs member ON member.id=origin.turn
    JOIN turn_runs target ON target.id=coalesce(member.merged_into,member.id)
    WHERE origin.kind='${kind}' AND origin.source=${source})`;
}

/** Read-only schema discovery also works on a scope rolled back to capture off. */
export function hasTurnRecords(db: SqlStorage) {
  return db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_runs'").toArray().length > 0;
}

export function purgeTurnRecords(db: SqlStorage, before: number, now: number) {
  if (!hasTurnRecords(db)) return false;
  const batchSize = 500;
  const hasBatchOwners = db.exec(`SELECT name FROM sqlite_master WHERE type='table'
    AND name IN ('workflow_jobs','workflow_batches')`).toArray().length === 2;
  // Each owner supplies its native state. A historical panel outcome cannot keep its own record alive.
  // A merged workflow_input is still owned by its canonical batch until that batch settles.
  const workflow = hasBatchOwners ? `AND NOT EXISTS (
    SELECT 1 FROM turn_origins parent
    JOIN workflow_batches b ON b.id=parent.source
    JOIN workflow_jobs j ON j.id=b.binding AND j.generation=b.generation
    WHERE parent.kind='workflow' AND parent.turn=coalesce(candidate.merged_into,candidate.id)
      AND (b.state IN ('open','sealed') OR (b.state='running' AND b.until_at>?2)))` : "";
  // Delete whole turns. ON DELETE CASCADE removes only their origins and spans.
  const deleted = db.exec(`DELETE FROM turn_runs WHERE id IN (
    SELECT candidate.id FROM turn_runs candidate WHERE candidate.decided<?1 AND NOT EXISTS (
    SELECT 1 FROM turn_origins o WHERE o.turn=candidate.id AND (
      (o.kind='run' AND o.source=(SELECT value FROM meta WHERE key='active_run')
        AND EXISTS (SELECT 1 FROM runs WHERE id=o.source AND status='running')) OR
      (o.kind='task' AND EXISTS (SELECT 1 FROM tasks WHERE id=o.source AND status IN ('dispatching','running','needs_input','unconfirmed'))) OR
      (o.kind='request' AND EXISTS (SELECT 1 FROM continuations WHERE id=o.source AND ended_at IS NULL
        AND until>?2 AND status IN ('waiting','resuming','answering'))) OR
      (o.kind='inbound' AND EXISTS (SELECT 1 FROM inbox WHERE id=o.source AND status='pending')) OR
      (o.kind IN ('workflow_lifecycle','outbox') AND EXISTS (
        SELECT 1 FROM outbox WHERE idem=CASE o.kind WHEN 'workflow_lifecycle' THEN 'workflow-grant:'||o.source ELSE o.source END
        AND status IN ('pending','draft'))) OR
      (o.kind='workflow_lifecycle' AND EXISTS (
        SELECT 1 FROM meta WHERE key='workflow-grant-prompt:'||json_extract(o.source,'$[0]')
          AND json_extract(value,'$.idem')='workflow-grant:'||o.source
          AND json_extract(value,'$.expires')>?2 AND coalesce(json_extract(value,'$.declined'),0)=0))
    )) ${workflow} ORDER BY candidate.rowid LIMIT ?3) RETURNING id`, before, now, batchSize).toArray();
  return deleted.length === batchSize;
}

/** A scope's own decision record. Sources are stable native keys, never audience credentials. */
export class TurnRuns {
  constructor(private db: SqlStorage) {
    for (const sql of schema) db.exec(sql);
    if (!liveSteps.has(db)) liveSteps.set(db, new Set());
  }
  private get live() { return liveSteps.get(this.db)!; }
  get(id: string) { return this.db.exec<Turn>("SELECT * FROM turn_runs WHERE id=?", id).toArray()[0]; }
  authority(row: Pick<Turn,"authority"|"input_ref">, scope: Scope): TurnAuthority {
    const stored: TurnAuthority = JSON.parse(row.authority);
    if (stored.entry || stored.kind !== "chat" || row.input_ref === null || scope.kind !== "user") return stored;
    // Older web turns recorded no entry. Use only their own retained first-party input.
    const input = this.db.exec<{source:string; source_id:string; kind:string; session_key:string; principal:string; data:string|null; reply_to:string|null}>(
      "SELECT source,source_id,kind,session_key,principal,data,reply_to FROM inbox WHERE id=? AND source='web'", row.input_ref
    ).toArray()[0];
    return input ? inputAuthority({...input, principal:JSON.parse(input.principal),
      data:JSON.parse(input.data ?? "null"), reply_to:JSON.parse(input.reply_to ?? "null")}, scope) : stored;
  }
  from(kind: string, source: string): string | undefined {
    return this.db.exec<{turn:string}>("SELECT turn FROM turn_origins WHERE kind=? AND source=?",kind,source).toArray()[0]?.turn;
  }
  link(kind: string, source: string, turn: string | undefined) {
    if (!turn) return;
    this.db.exec("INSERT OR IGNORE INTO turn_origins(kind,source,turn) VALUES(?,?,?)",kind,source,turn);
  }
  admit(kind: string, source: string, authority: TurnAuthority, now: number, outcome: RunOutcome = "queued") {
    const existing = this.from(kind,source);
    if (existing) return existing;
    const id = crypto.randomUUID();
    this.db.exec("INSERT INTO turn_runs(id,outcome,reason,started,decided,authority) VALUES(?,?,?,?,?,?)",
      id,outcome,outcome === "queued" ? "input_queued" : "input_admitted",now,now,JSON.stringify(authority));
    this.link(kind,source,id);
    return id;
  }
  decide(id: string | undefined, to: RunOutcome, reason: ReasonCode, subject: Entry | null = null, deadline: number | null = null) {
    if (!id) return false;
    const row = this.get(id);
    if (!row || !(outcomeReasons[to] as readonly string[]).includes(reason)) return false;
    const storedSubject = subject ? JSON.stringify(subject) : null;
    const updatedWait = row.outcome === to && (to === "waiting_confirmation" || to === "waiting_grant")
      && (row.subject !== storedSubject || row.deadline !== deadline);
    if (!updatedWait && !canTransition(row.outcome,to,row.checkpoint ?? undefined,reason)) return false;
    this.db.exec("UPDATE turn_runs SET outcome=?,reason=?,subject=?,revision=revision+1,decided=?,checkpoint=?,deadline=?,ended=? WHERE id=? AND revision=?",
      to,reason,storedSubject,Date.now(),to === "paused" || to === "unknown" ? row.outcome : null,deadline,openOutcome(to) ? null : Date.now(),id,row.revision);
    if (!openOutcome(to)) this.endVanished(id, Date.now());
    return true;
  }
  merge(member: string, canonical: string) {
    if (member !== canonical && this.decide(member,"merged","coalesced")) {
      this.db.exec("UPDATE turn_runs SET merged_into=? WHERE id=?",canonical,member);
      this.db.exec("UPDATE turn_runs SET revision=revision+1 WHERE id=?",canonical);
    }
  }
  /** Only a delivered, open worker question is evidence that this turn is waiting on a person. */
  recordWorkerWait(turn: string | undefined): boolean {
    if (!turn) return false;
    const row = this.db.exec<{requested_by:string|null}>(`
      SELECT t.requested_by FROM turn_origins a JOIN tasks t ON t.id=a.source
      JOIN outbox o ON o.idem=json_extract(t.pending,'$.ask')
      WHERE a.kind='task' AND a.turn=? AND t.status='needs_input' AND o.status='sent' AND o.closed IS NULL
      ORDER BY o.id DESC LIMIT 1`,turn).toArray()[0];
    if (!row) return false;
    this.decide(turn,"waiting_confirmation","question_shown",this.waitEntry(turn,row.requested_by));
    return true;
  }
  claim(run: string, inputs: {id:number}[]) {
    const ids = inputs.map(e => this.from("inbound",String(e.id)));
    const canonical = ids[0];
    if (!canonical) return;
    this.link("run",run,canonical);
    for (const member of ids) if (member) this.merge(member,canonical);
    if (!this.recordWorkerWait(canonical)) this.decide(canonical,"deciding","input_admitted");
  }
  start(id: string, key: string, stage: Stage, operation: string, at: number, outbound?: string) {
    const row = this.get(id);
    if (!row) return;
    const trace = row.root_trace ?? hexId();
    if (!row.root_trace) this.db.exec("UPDATE turn_runs SET root_trace=? WHERE id=?",trace,id);
    this.db.exec(`INSERT OR IGNORE INTO spans(trace_id,span_id,turn_id,attempt_key,stage,name,kind,operation,started_at,status,outbound_id)
      VALUES(?,?,?,?,?,?,?,?,?,'active',?)`,trace,hexId().slice(0,16),id,key,stage,operation,
      stage === "receipt" ? "producer" : stage === "inbound" ? "consumer" : "internal",operation,at,outbound ?? null);
  }
  /** A step inside the assistant's work: a model call or a tool call, opened before it starts so that a
   * step cut short still leaves its evidence. Only names, counts and dispositions are kept here; what was
   * said and returned stays in the transcript under its own rules. */
  begin(run: string, key: string, step: {name: string; operation: string; kind: "client" | "internal"; started: number; attributes: Record<string, string | number>}) {
    const id = this.from("run",run);
    const row = id ? this.get(id) : undefined;
    if (!id || !row) return;
    const trace = row.root_trace ?? hexId();
    if (!row.root_trace) this.db.exec("UPDATE turn_runs SET root_trace=? WHERE id=?",trace,id);
    this.db.exec(`INSERT OR IGNORE INTO spans(trace_id,span_id,turn_id,attempt_key,stage,name,kind,operation,started_at,status,attributes)
      VALUES(?,?,?,?,'assistant',?,?,?,?,'active',?)`,trace,hexId().slice(0,16),id,key,step.name,step.kind,step.operation,step.started,JSON.stringify(step.attributes));
    this.live.add(key);
  }
  /** Steps this run left open when its Worker went away: their result is not known, and they end here. */
  abandon(run: string, at: number) {
    const id = this.from("run",run);
    if (!id) return;
    this.db.exec(`UPDATE spans SET duration_ms=MAX(0,?-started_at),status='done',attributes=json_patch(attributes,?)
      WHERE turn_id=? AND stage='assistant' AND status='active' AND (attempt_key LIKE ? OR attempt_key LIKE ?)`,
      at,JSON.stringify({"aoa.disposition":"interrupted"}),id,"model:"+run+":%","tool:"+run+":%");
  }
  /** Keeps what went into ("input") or came out of ("output") a step of this run. A picture's bytes are
   * not kept: they were shown for this turn only, and a line stands in their place. Nothing is kept for a
   * run whose content is already withheld (a call that comes back after the run was stopped or cleared). */
  keep(run: string, key: string, part: "input" | "output", value: unknown) {
    const id = this.from("run",run);
    if (!id || this.contentState(run)) return;
    const text = typeof value === "string" ? value : JSON.stringify(value, (k, v) => k === "image_url" && typeof v === "string" && v.startsWith("data:") ? PICTURE_NOT_KEPT : v) ?? "";
    // (Cut by the database, in characters, as it reads them back: never half of one.)
    this.db.exec("INSERT OR REPLACE INTO span_content(turn_id,attempt_key,part,body,truncated) VALUES(?,?,?,substr(?,1,?),length(?)>?)",
      id,key,part,text,CONTENT_LIMIT,text,CONTENT_LIMIT);
  }
  /** What is decided of this run's content: "clear", a reason it is withheld, or nothing yet. */
  private contentState(run: string): string | undefined {
    return this.db.exec<{state:string}>("SELECT state FROM span_content_runs WHERE run_id=?",run).toArray()[0]?.state;
  }
  /** The run's steps no longer keep or show what went into or came out of them, and say why. Final: a run
   * withheld is never made clear. */
  withhold(run: string, reason: WithheldReason) {
    const id = this.from("run",run);
    if (!id) return;
    this.db.exec("INSERT INTO span_content_runs(run_id,turn_id,state) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET state=excluded.state WHERE state='clear'",run,id,reason);
    this.db.exec("DELETE FROM span_content WHERE turn_id=? AND (attempt_key LIKE ? OR attempt_key LIKE ?)",id,"model:"+run+":%","tool:"+run+":%");
  }
  /** The run ended normally and nothing in it is withheld: what its steps kept may be shown, to whoever may read it then. */
  clear(run: string) {
    const id = this.from("run",run);
    if (id) this.db.exec("INSERT OR IGNORE INTO span_content_runs(run_id,turn_id,state) VALUES(?,?,'clear')",run,id);
  }
  /**
   * Notes what this run's model is given rests on, before it is kept, from what the window given to it was made of
   * (`given`): each message taken up by a run whose turn is in that window, and each message shown in it besides (one
   * led back to, a topic's root) — the message by the revision it came with, or as heard; the one it replied to, by the
   * revision its words were had at; and each further up the chain it stands in — and the conversations those came in,
   * whose background the run may read. Where the run read this place's history (`history`), all that was heard here.
   * Noted at each model step, as the window moves; a source noted once stays as first noted.
   */
  heard(run: string, given: { runs: string[]; inbox: number[]; answers?: number[] }, history: boolean) {
    const id = this.from("run",run);
    if (!id) return;
    const took = "inbox i WHERE i.kind='message' AND (i.run_id IN (SELECT value FROM json_each(?)) OR i.id IN (SELECT value FROM json_each(?)))";
    const add = (select: string) => this.db.exec(
      `INSERT OR IGNORE INTO span_content_sources(turn_id,run_id,kind,key,revision,holder) ${select}`,id,run,JSON.stringify(given.runs),JSON.stringify(given.inbox));
    // (The one replied to first: by the revision its words were had at, where that is known.)
    add(`SELECT ?,?,'mark',json_extract(i.data,'$.quoted_mark.subject'),CAST(COALESCE(json_extract(i.data,'$.quoted_mark.revision'),0) AS INTEGER),
      COALESCE(json_extract(i.data,'$.quoted_mark.holder'),'') FROM ${took} AND json_type(i.data,'$.quoted_mark.subject')='text'`);
    add(`SELECT ?,?,'mark',${MARK_KEY},${MARK_REVISION},${MARK_HOLDER} FROM ${took}`);
    add(`SELECT ?,?,'mark',json_extract(i.data,'$.replies_to'),0,'${AS_HEARD}' FROM ${took} AND json_type(i.data,'$.replies_to')='text'`);
    add(`SELECT ?,?,'mark',json_extract(c.value,'$.subject'),0,'${AS_HEARD}' FROM ${took.replace("inbox i", "inbox i, json_each(i.data,'$.chain') c")} AND json_type(c.value,'$.subject')='text'`);
    add(`SELECT DISTINCT ?,?,'place',i.session_key,0,'' FROM ${took}`);
    // A delivered answer whose words were shown (a topic's background): by its delivery, read again as answers are.
    for (const each of given.answers ?? []) this.db.exec("INSERT OR IGNORE INTO span_content_sources(turn_id,run_id,kind,key) VALUES(?,?,'answer',?)",id,run,String(each));
    if (history) this.db.exec("INSERT OR IGNORE INTO span_content_sources(turn_id,run_id,kind,key) VALUES(?,?,'history','')",id,run);
  }
  /**
   * Why what each step of this turn kept may not be shown now, though its run ended clear, by span: its answer has
   * since been kept to one person ("private"), or something it rests on (see `heard`) has since been taken back or
   * changed ("recalled"): a message, by a later revision, its deletion or another holder of the same one; one heard in
   * the background of a conversation it was in, before the step; a delivered answer shown in it that is no longer one
   * here (taken back), or that is now kept to some people ("private"), as `group_answers` has it. One query, in the database.
   */
  standing(turn: string): Map<string, WithheldReason> {
    const R = RUN_OF_KEY, T = "s.started_at";
    const changed = (subject: string, revision: string, holder: string) =>
      `(v.deleted=1 OR v.revision>${revision} OR (${revision}>0 AND v.revision=${revision} AND v.holder<>${holder}))`;
    const rows = this.db.exec<{span_id:string;why:string|null}>(
      `SELECT s.span_id, CASE
         WHEN EXISTS(SELECT 1 FROM outbox o WHERE o.private=1 AND o.run_id=${R}) THEN 'private'
         WHEN EXISTS(SELECT 1 FROM span_content_sources x WHERE x.run_id=${R} AND x.kind='answer'
           AND NOT EXISTS(SELECT 1 FROM group_answers a WHERE a.outbox_id=CAST(x.key AS INTEGER))) THEN 'recalled'
         WHEN EXISTS(SELECT 1 FROM span_content_sources x JOIN group_answers a ON a.outbox_id=CAST(x.key AS INTEGER)
           WHERE x.run_id=${R} AND x.kind='answer' AND a.restricted IS NOT 0) THEN 'private'
         WHEN EXISTS(SELECT 1 FROM span_content_sources x JOIN revisions v ON v.subject=x.key
           WHERE x.run_id=${R} AND x.kind='mark' AND ${changed("x.key","x.revision","x.holder")}) THEN 'recalled'
         WHEN EXISTS(SELECT 1 FROM span_content_sources x JOIN side_chat c ON c.session_key=x.key
           WHERE x.run_id=${R} AND x.kind='place' AND c.recalled=1 AND c.received_at<=${T}) THEN 'recalled'
         WHEN EXISTS(SELECT 1 FROM span_content_sources x WHERE x.run_id=${R} AND x.kind='history') AND (
           EXISTS(SELECT 1 FROM side_chat c WHERE c.recalled=1 AND c.received_at<=${T}) OR
           EXISTS(SELECT 1 FROM inbox i JOIN revisions v ON v.subject=${MARK_KEY}
             WHERE i.kind='message' AND i.received_at<=${T} AND ${changed(MARK_KEY, MARK_REVISION, MARK_HOLDER)})) THEN 'recalled'
       END AS why
       FROM spans s WHERE s.turn_id=? AND s.stage='assistant' AND (s.attempt_key LIKE 'model:%' OR s.attempt_key LIKE 'tool:%')`,turn).toArray();
    return new Map(rows.flatMap((row) => row.why ? [[row.span_id, row.why as WithheldReason]] : []));
  }
  /** Each step's technical detail, by span: model and tokens from its attributes, and the size of its kept
   * content, in characters, where it may be shown. No content: a part is read on its own (see `part`). */
  details(turn: string): Map<string, StepDetail> {
    const result = new Map<string, StepDetail>();
    const rows = this.db.exec<{span_id:string;attempt_key:string;attributes:string;state:string|null;part:string|null;chars:number|null;truncated:number|null}>(
      `SELECT s.span_id,s.attempt_key,s.attributes,r.state,c.part,length(c.body) AS chars,c.truncated FROM spans s
       LEFT JOIN span_content_runs r ON r.turn_id=s.turn_id AND r.run_id=${RUN_OF_KEY}
       LEFT JOIN span_content c ON c.turn_id=s.turn_id AND c.attempt_key=s.attempt_key
       WHERE s.turn_id=? AND s.stage='assistant'`,turn).toArray();
    for (const row of rows) {
      const detail = result.get(row.span_id) ?? (() => {
        const a = JSON.parse(row.attributes || "{}") as Record<string, unknown>, d: StepDetail = {};
        if (typeof a[GEN_AI.model] === "string") d.model = a[GEN_AI.model] as string;
        if (typeof a[GEN_AI.inputTokens] === "number") d.input_tokens = a[GEN_AI.inputTokens] as number;
        if (typeof a[GEN_AI.outputTokens] === "number") d.output_tokens = a[GEN_AI.outputTokens] as number;
        if (typeof a[GEN_AI.cachedInputTokens] === "number") d.cached_input_tokens = a[GEN_AI.cachedInputTokens] as number;
        if (/^(model|tool):/.test(row.attempt_key) && row.state !== "clear") d.withheld = (row.state ?? "unsettled") as WithheldReason;
        return d;
      })();
      if (!detail.withheld && (row.part === "input" || row.part === "output")) detail[row.part] = {chars:row.chars ?? 0,truncated:Boolean(row.truncated)};
      result.set(row.span_id, detail);
    }
    return result;
  }
  /** One piece of a step's kept input or output, if it may be shown: at most `limit` characters from `offset`,
   * counted and cut by the database. */
  part(turn: string, span: string, part: "input" | "output", offset: number, limit = PART_LIMIT): {text:string;offset:number;next:number|null;total:number;truncated:boolean;started_at:number} | undefined {
    const take = Math.min(Math.max(1, Math.floor(limit)), PART_LIMIT), from = Math.max(0, Math.floor(offset));
    const row = this.db.exec<{text:string;total:number;truncated:number;started_at:number}>(
      `SELECT substr(c.body,?+1,?) AS text,length(c.body) AS total,c.truncated,s.started_at FROM spans s
       JOIN span_content c ON c.turn_id=s.turn_id AND c.attempt_key=s.attempt_key
       JOIN span_content_runs r ON r.turn_id=s.turn_id AND r.run_id=${RUN_OF_KEY} AND r.state='clear'
       WHERE s.turn_id=? AND s.span_id=? AND s.stage='assistant' AND c.part=?`,from,take,turn,span,part).toArray()[0];
    if (!row) return undefined;
    const start = Math.min(from, row.total), end = Math.min(row.total, start + take);
    return {text:row.text,offset:start,next:end < row.total ? end : null,total:row.total,truncated:Boolean(row.truncated),started_at:row.started_at};
  }
  /** When a turn ends, its steps still open in storage that no attempt here is waiting on end as
   * interrupted; a step a live attempt is waiting on is closed by that attempt, as observed. */
  private endVanished(turn: string, at: number) {
    const open = this.db.exec<{attempt_key:string}>("SELECT attempt_key FROM spans WHERE turn_id=? AND stage='assistant' AND status='active'",turn).toArray();
    for (const {attempt_key} of open) if (!this.live.has(attempt_key))
      this.db.exec(`UPDATE spans SET duration_ms=MAX(0,?-started_at),status='done',attributes=json_patch(attributes,?)
        WHERE turn_id=? AND attempt_key=? AND status='active'`,at,JSON.stringify({"aoa.disposition":"interrupted"}),turn,attempt_key);
  }
  /** Removes a step that another record already shows (a reply shown by its delivery). */
  drop(run: string, key: string) {
    this.live.delete(key);
    const id = this.from("run",run);
    if (id) {
      this.db.exec("DELETE FROM spans WHERE turn_id=? AND attempt_key=? AND stage='assistant'",id,key);
      this.db.exec("DELETE FROM span_content WHERE turn_id=? AND attempt_key=?",id,key);
    }
  }
  /** Closes a step opened by begin(), once: a later close of the same attempt changes nothing. */
  close(run: string, key: string, at: number, outcome: {problem?: boolean; error?: string; attributes?: Record<string, string | number>} = {}) {
    this.live.delete(key);
    const id = this.from("run",run);
    if (!id) return;
    this.db.exec(`UPDATE spans SET duration_ms=MAX(0,?-started_at),status=?,error_type=?,attributes=json_patch(attributes,?)
      WHERE turn_id=? AND attempt_key=? AND status='active'`,at,outcome.problem ? "problem" : "done",outcome.error ?? null,
      JSON.stringify(outcome.attributes ?? {}),id,key);
  }
  end(id: string, key: string, at: number, problem = false, receipt: AttemptReceipt["state"] | null = null) {
    this.db.exec(`UPDATE spans SET duration_ms=MAX(0,?-started_at),status=?,receipt=? WHERE turn_id=? AND attempt_key=?
      AND (duration_ms IS NULL OR receipt='unconfirmed')`,at,problem ? "problem" : "done",receipt,id,key);
  }
  input(sqlId: number, e: InboundEvent, now: number, scope?: Scope) {
    const parent = e.source === "worker" ? this.from("task",e.principal.id) : undefined;
    if (parent) this.link("inbound",String(sqlId),parent);
    const authority = inputAuthority(e,scope);
    if (authority.kind === "timer" && e.principal.kind === "timer" && e.kind === "timer") {
      const row = this.db.exec<{delegation:string|null}>("SELECT delegation FROM timers WHERE id=?",e.principal.id).toArray()[0];
      const setter = row?.delegation && JSON.parse(row.delegation);
      if (setter?.connector === "feishu" && setter.origin?.app_id && setter.origin.tenant_key && setter.person)
        authority.entry = {issuer:"feishu",realm:JSON.stringify([setter.origin.app_id,setter.origin.tenant_key]),subject:setter.person};
    }
    const id = parent ?? this.admit("inbound",String(sqlId),authority,now);
    if (!parent) this.db.exec("UPDATE turn_runs SET input_ref=? WHERE id=?",sqlId,id);
    this.start(id,"input:"+sqlId,"inbound","receive",now);
    this.end(id,"input:"+sqlId,now);
  }
  task(taskId: string, state: "executing" | "unknown" | "waiting_confirmation" | "deciding", reason: ReasonCode) {
    const id = this.from("task",taskId);
    if (!id) return;
    const now = Date.now();
    if (state === "executing") this.start(id,"task:"+taskId,"executor","process work",now);
    if (state === "deciding" || state === "unknown") this.end(id,"task:"+taskId,now,state === "unknown");
    this.decide(id,state,reason);
  }
  // An already closed child cannot settle siblings that are still working on the same input.
  private hasOutstanding(turn: string) {
    return this.db.exec(`SELECT 1 FROM turn_origins a WHERE a.turn=? AND (
      (a.kind='task' AND EXISTS (SELECT 1 FROM tasks t WHERE t.id=a.source AND t.status NOT IN ('succeeded','failed','lost','cancelled'))) OR
      (a.kind='request' AND EXISTS (SELECT 1 FROM continuations c WHERE c.id=a.source AND c.status IN ('waiting','resuming','answering'))) OR
      (a.kind='run' AND EXISTS (SELECT 1 FROM runs r WHERE r.id=a.source AND r.status='running'))
    ) LIMIT 1`,turn).toArray().length > 0;
  }

  childClosed(kind: "request" | "task", source: string) {
    const turn = this.from(kind,source);
    if (turn) this.settleTurn(turn);
  }

  taskResumed(task: string) {
    const turn = this.from("task",task);
    if (!turn) return;
    const outcome = this.get(turn)?.outcome;
    if (outcome === "waiting_confirmation") this.decide(turn,"deciding","wait_resumed");
    else if (outcome !== "deciding") return;
    this.task(task,"executing","task_accepted");
  }

  // Persist an addressee only when the person recorded by the wait owner has one
  // unambiguous originating account. Another group approver, an ambiguous identity or a
  // legacy request without that evidence gets the generic waiting message.
  waitEntry(turn: string | undefined, person: string | null | undefined): Entry | null {
    if (!turn || !person) return null;
    const rows = this.db.exec<{ entry: string }>(`SELECT DISTINCT json_extract(authority,'$.entry') AS entry
      FROM turn_runs WHERE (id=? OR merged_into=?) AND json_extract(authority,'$.entry.subject')=? LIMIT 2`,turn,turn,person).toArray();
    return rows.length === 1 ? JSON.parse(rows[0].entry) : null;
  }

  taskWaitEntry(turn: string | undefined, outboxKey: string) {
    if (!turn) return null;
    const task = this.db.exec<{ requested_by: string | null }>(`SELECT t.requested_by FROM turn_origins a
      JOIN tasks t ON t.id=a.source WHERE a.kind='task' AND a.turn=? AND t.status='needs_input'
      AND json_extract(t.pending,'$.ask')=? LIMIT 1`,turn,outboxKey).toArray()[0];
    return this.waitEntry(turn,task?.requested_by);
  }

  /** A physical run can close before its final send or after the send finished. Both boundaries settle here. */
  settleChat(run: string) {
    const turn = this.from("run",run);
    if (turn && this.db.exec("SELECT 1 FROM runs WHERE id=? AND status='done'",run).toArray().length)
      this.settleTurn(turn);
  }

  private settleTurn(turn: string) {
    const current = this.get(turn);
    if (!current || !["deciding","executing","waiting_confirmation","waiting_grant","delivery_unconfirmed","unknown"].includes(current.outcome)) return;
    if (this.hasOutstanding(turn)) return;
    const replies = this.db.exec<{status:string;refused:number}>(`SELECT o.status, EXISTS(
      SELECT 1 FROM spans s WHERE s.turn_id=a.turn AND s.outbound_id=CAST(o.id AS TEXT) AND s.receipt='refused'
    ) AS refused FROM turn_origins a
    JOIN runs r ON r.id=a.source AND r.status='done' JOIN outbox o ON o.run_id=r.id
    WHERE a.turn=? AND a.kind='run' AND (o.authored=1 OR o.idem LIKE 'answer:%') AND o.ask IS NULL AND o.interaction IS NULL`,turn).toArray();
    if (!replies.length) {
      this.decide(turn,"unknown","missing_evidence");
      return;
    }
    if (replies.some(r=>["pending","draft"].includes(r.status))) return;
    // When a denied request has ended, the normal final reply is evidence of delivery too.
    if (current.outcome === "waiting_confirmation" || current.outcome === "waiting_grant")
      this.decide(turn,"deciding","wait_resumed");
    if (replies.every(r=>r.status === "sent")) this.decide(turn,"delivered","channel_accepted");
    else if (replies.some(r=>["unverified","reconciling"].includes(r.status) || (r.status === "dead" && !r.refused))) this.decide(turn,"delivery_unconfirmed","receipt_missing");
    else if (replies.every(r=>r.status === "dead" && r.refused)) this.decide(turn,"send_failed","channel_refused");
    else if (replies.some(r=>r.status === "sent") && replies.some(r=>r.refused)) this.decide(turn,"partial","part_unavailable");
  }
  delivery(row: {id?:unknown; idem?:unknown; run_id?:unknown; authored?:unknown; attempts?:unknown; target?:unknown}, state: AttemptReceipt["state"] | "started", at: number) {
    const key = String(row.idem);
    const turn = typeof row.run_id === "string" ? this.from("run",row.run_id) :
      this.from("outbox",key);
    if (!turn) return;
    const attempt = "send:"+row.id+":"+String(row.attempts ?? 0);
    if (state === "started") {
      this.start(turn,attempt,"receipt","send",at,String(row.id));
      const target = typeof row.target === "string" ? JSON.parse(row.target) : null;
      this.db.exec("UPDATE spans SET channel=? WHERE turn_id=? AND attempt_key=?",target?.connector ?? null,turn,attempt);
    }
    else {
      this.end(turn,attempt,at,state !== "accepted",state);
      if (typeof row.run_id === "string") this.settleChat(row.run_id);
    }
  }
  panel(turn: Turn, detailed: boolean, canStop: boolean, viewer: ViewerIdentity, repository: string | null = null): RunPanel {
    // A finished turn's step whose attempt went away with its object, after the turn ended, ends here: as of the end.
    if (!openOutcome(turn.outcome)) this.endVanished(turn.id, turn.decided);
    const spans = this.db.exec<Span>("SELECT * FROM spans WHERE turn_id=? ORDER BY started_at,rowid",turn.id).toArray();
    const deliveries = new Map<string,RunPanel["deliveries"][number]>();
    const steps: PanelStep[] = [];
    for (const s of spans) {
      if (s.outbound_id && detailed) {
        const channel = s.channel ?? "unknown";
        const at = s.started_at+(s.duration_ms ?? 0);
        const receipt: AttemptReceipt | null = !s.receipt ? null : s.receipt === "refused"
          ? {state:"refused",reason_code:"channel_refused",channel,at} : {state:s.receipt,channel,at};
        const delivery = deliveries.get(s.outbound_id) ?? {outbound_ref:s.outbound_id,receipt:null,attempts:[]};
        delivery.attempts.push({attempt_ref:s.span_id,receipt});
        if (receipt) delivery.receipt = receipt;
        deliveries.set(s.outbound_id,delivery);
      }
      // Titles and summaries are fixed vocabulary. No source text, resource labels or provider receipt is exposed.
      const attributes = JSON.parse(s.attributes || "{}") as Record<string, unknown>;
      const words = stepWords(s.operation, attributes);
      if (detailed) steps.push({trace_id:s.trace_id,span_id:s.span_id,stage:s.stage,state:s.status,
        title:words ?? s.operation,summary:words ? stepSummary(s) : null,detail_hidden:!words,evidence:[],started_at:s.started_at,
        ended_at:s.duration_ms === null ? null : s.started_at+s.duration_ms,duration_ms:s.duration_ms,...stepFacts(s.operation)});
    }
    const who: Entry | null = turn.subject ? JSON.parse(turn.subject) : null;
    const viewerRef = { label: "你", ref: "self" };
    const subject = ownedBy(viewer, who) ? viewerRef : null;
    const authority: TurnAuthority = JSON.parse(turn.authority);
    const input = detailed && turn.input_ref ? this.db.exec<{text:string|null}>("SELECT text FROM inbox WHERE id=? AND kind='message'",turn.input_ref).toArray()[0] : null;
    return {turn_id:turn.id,outcome:turn.outcome,reason_code:turn.reason,
      title:input?.text?.split(/\r?\n/,1)[0]?.slice(0,160) || null,
      origin:{kind:authority.kind,label:null},requested_by:detailed && ownedBy(viewer, authority.entry) ? viewerRef : null,
      repository:detailed ? repository : null, ended_at:turn.ended,
      wait:(turn.outcome === "waiting_grant" || turn.outcome === "waiting_confirmation") ? {deadline_at:turn.deadline,on:subject} : null,
      stopped_by:turn.outcome === "stopped" ? subject : null,stopped_at:turn.outcome === "stopped" ? turn.decided : null,
      merged_into:detailed ? turn.merged_into : null,
      subject:subject ? {kind:"person",...subject} : null,decided_at:turn.decided,revision:turn.revision,
      started_at:turn.started,root_trace_id:detailed ? turn.root_trace : null,
      not_reached:turn.outcome === "no_change" ? ["assistant","executor","receipt"] : [],can:{stop:canStop && openOutcome(turn.outcome)},
      deliveries:[...deliveries.values()],steps};
  }
}

/** The kind of a step, for the trace's colours. Its model and token counts are technical detail (see `details`). */
function stepFacts(operation: string): Pick<PanelStep, "kind"> {
  return {kind: operation === GEN_AI.executeTool ? "tool" : operation === GEN_AI.chat ? "model" : "io"};
}
const RECEIPT_WORDS: Record<string,string> = {accepted:"渠道已接收",refused:"渠道拒绝了这条回复",unconfirmed:"还不确定渠道是否收到"};
const DISPOSITION_WORDS: Record<string,string> = {refused:"没有照做",failed:"没有成功",deferred:"推迟到稍后",discarded:"已停止，结果没有使用",interrupted:"中断了，结果不明"};
function stepSummary(s: Span): string | null {
  if (s.operation === "send") return s.receipt ? RECEIPT_WORDS[s.receipt] ?? null : s.status === "active" ? "正在发送" : null;
  if (s.status === "active") return "进行中";
  const attributes = JSON.parse(s.attributes || "{}") as Record<string,unknown>;
  if (s.operation === GEN_AI.chat && attributes[AOA_DISPOSITION] === "done") {
    try { return nextWords(JSON.parse(String(attributes[AOA_NEXT]))); } catch { return null; }
  }
  const disposition = (JSON.parse(s.attributes || "{}") as Record<string,unknown>)[AOA_DISPOSITION];
  if (typeof disposition === "string" && DISPOSITION_WORDS[disposition]) return DISPOSITION_WORDS[disposition];
  return s.status === "problem" ? "没有成功" : null;
}
