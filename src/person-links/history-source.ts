import type { Entry } from "../connectors/declarations";
import { privateSessionKey } from "../events";
import type { BrainStore } from "../brain/store";
import { HISTORY_KEPT_MS } from "../brain/history";
import type { ChatMessage } from "../web/history";
import { webSessionKey } from "../web/history";

export type HistoryPosition = { at: number; id: string };
export type SourceRead = { before: HistoryPosition | null } | { after: number };
export type SharedMessage = ChatMessage & { source: "feishu" | "web"; expires_at?: number };
/** Only metadata about what another store disclosed. Never keep a second copy of a message. */
export type HistoryProof = { consent: string; revision: number };

export function entrySession(entry: Entry) {
  if (entry.issuer === "web") return webSessionKey;
  if (entry.issuer !== "feishu") throw Error("unsupported private channel");
  const [app_id, tenant_key] = JSON.parse(entry.realm) as [string, string];
  return privateSessionKey("feishu", { app_id, tenant_key });
}

const ready = new WeakSet<BrainStore>();
/** Historical rows use their original keys. Only future arrivals need a delivery sequence.
 * No body is copied and no retrospective index build delays the first page. */
export function watchPrivateHistory(store: BrainStore) {
  if (ready.has(store)) return;
  store.sql.exec(`CREATE TABLE IF NOT EXISTS private_history_arrivals (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL UNIQUE);
    CREATE TABLE IF NOT EXISTS private_history_version (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL, content_rev INTEGER NOT NULL);
    INSERT OR IGNORE INTO private_history_version VALUES (1,0,0);
    CREATE TABLE IF NOT EXISTS private_history_inputs(run TEXT NOT NULL,consent TEXT NOT NULL,revision INTEGER NOT NULL,expires INTEGER NOT NULL,
      PRIMARY KEY(run,consent,revision));
    CREATE TRIGGER IF NOT EXISTS private_history_forget_inputs AFTER DELETE ON runs BEGIN
      DELETE FROM private_history_inputs WHERE run=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS private_history_in AFTER INSERT ON inbox WHEN NEW.kind='message' AND NEW.source IN ('feishu','web') BEGIN
      INSERT INTO private_history_arrivals(message) VALUES ('p:'||NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS private_history_question AFTER UPDATE OF status ON outbox
      WHEN NEW.status='sent' AND NEW.ask IS NOT NULL AND OLD.status!='sent' BEGIN
      INSERT OR IGNORE INTO private_history_arrivals(message) VALUES ('q:'||NEW.id); END;
    CREATE TRIGGER IF NOT EXISTS private_history_finish AFTER UPDATE OF status ON runs
      WHEN NEW.status='done' AND OLD.status!='done' BEGIN
      DELETE FROM private_history_arrivals WHERE message IN (SELECT 'a:'||outbox_id FROM said WHERE run_id=NEW.id);
      INSERT INTO private_history_arrivals(message) SELECT 'a:'||outbox_id FROM said WHERE run_id=NEW.id ORDER BY outbox_id; END;
    CREATE TRIGGER IF NOT EXISTS private_history_out AFTER INSERT ON said BEGIN
      INSERT INTO private_history_arrivals(message) VALUES ('a:'||NEW.outbox_id); END;`);
  for (const [table, key] of [
    ["inbox", "'p:'||OLD.id"],
    ["said", "'a:'||OLD.outbox_id"],
    ["outbox", "'q:'||OLD.id"],
  ]) {
    store.sql
      .exec(`CREATE TRIGGER IF NOT EXISTS private_history_prune_${table} AFTER DELETE ON ${table} BEGIN
      DELETE FROM private_history_arrivals WHERE message=${key};
      UPDATE private_history_version SET rev=rev+1,content_rev=content_rev+1; END;`);
  }
  for (const [table, fields] of [
    ["inbox", "text,data,principal,reply_to,session_key"],
    ["said", "text,restricted,target,reads,person,receipt_subject,session_id"],
    ["outbox", "text,guard,private,closed,target"],
    ["runs", "session_id"],
    ["revisions", "deleted,revision,holder"],
  ]) {
    store.sql
      .exec(`CREATE TRIGGER IF NOT EXISTS private_history_edit_${table} AFTER UPDATE OF ${fields} ON ${table}
      WHEN ${fields
        .split(",")
        .map((f) => "OLD." + f + " IS NOT NEW." + f)
        .join(
          " OR ",
        )} BEGIN UPDATE private_history_version SET rev=rev+1,content_rev=content_rev+1; END;`);
  }
  store.sql
    .exec(`CREATE TRIGGER IF NOT EXISTS private_history_withdrawn AFTER UPDATE OF status ON inbox
      WHEN (OLD.status IN ('dead','dropped')) IS NOT (NEW.status IN ('dead','dropped')) BEGIN
      UPDATE private_history_version SET rev=rev+1,content_rev=content_rev+1; END;
    CREATE TRIGGER IF NOT EXISTS private_history_revision AFTER INSERT ON revisions BEGIN
    UPDATE private_history_version SET rev=rev+1,content_rev=content_rev+1; END;`);
  if (store.turns)
    store.sql.exec(`CREATE TRIGGER IF NOT EXISTS private_history_run_change
    AFTER UPDATE OF outcome,reason,ended,merged_into ON turn_runs
    WHEN OLD.outcome IS NOT NEW.outcome OR OLD.reason IS NOT NEW.reason OR OLD.ended IS NOT NEW.ended OR OLD.merged_into IS NOT NEW.merged_into
    BEGIN UPDATE private_history_version SET rev=rev+1; END;`);
  ready.add(store);
}
export function privateHistoryVersion(store: BrainStore) {
  watchPrivateHistory(store);
  return store.rows<{ rev: number }>("SELECT rev FROM private_history_version WHERE id=1")[0].rev;
}

export function privateContentVersion(store: BrainStore) {
  watchPrivateHistory(store);
  return store.rows<{ content_rev: number }>(
    "SELECT content_rev FROM private_history_version WHERE id=1",
  )[0].content_rev;
}
export function rememberSharedInputs(
  store: BrainStore,
  run: string,
  proof: HistoryProof,
  expires: number,
) {
  store.sql.exec(
    `INSERT INTO private_history_inputs VALUES(?,?,?,?) ON CONFLICT(run,consent,revision)
    DO UPDATE SET expires=min(expires,excluded.expires)`,
    run,
    proof.consent,
    proof.revision,
    expires,
  );
}

export function sharedHistory(
  store: BrainStore,
  entry: Entry,
  pos: SourceRead,
  limit = 50,
  proof?: HistoryProof,
  turn?: string,
) {
  const scope = store.scope();
  if (
    scope.kind !== "user" ||
    scope.id !== entry.subject ||
    (entry.issuer === "web" && entry.realm !== scope.tenant)
  )
    throw Error("wrong private conversation");
  const session = entrySession(entry);
  const chat = entry.issuer === "feishu";
  const [app, org] = chat ? (JSON.parse(entry.realm) as [string, string]) : ["", ""];
  const input = `i.session_key=?1 AND i.source=?2 AND i.kind='message' AND i.status NOT IN ('dead','dropped')
    AND json_extract(i.principal,'$.kind')='human' AND json_extract(i.principal,'$.id')=?3
    AND json_extract(i.principal,'$.explicit')=1 AND json_type(i.principal,'$.unlinked') IS NULL
    AND json_extract(i.data,'$.direct')=1 AND json_type(i.data,'$.group') IS NULL
    AND json_extract(i.reply_to,'$.connector')=?2
    AND ${
      chat
        ? `json_extract(i.data,'$.origin.app_id')=?4 AND json_extract(i.data,'$.origin.tenant_key')=?5
      AND json_extract(i.data,'$.chat_type')='p2p' AND json_extract(i.reply_to,'$.address.app_id')=?4
      AND json_extract(i.reply_to,'$.address.chat_id')=json_extract(i.data,'$.chat_id')`
        : "json_extract(i.reply_to,'$.address.session')=?1"
    }
    AND ${["card", "question", "reply_only", "routed_from", "about_question", "replies_to", "quote_preview", "quoted", "chain", "consumed", "documents", "pictures"].map((key) => "json_type(i.data,'$." + key + "') IS NULL").join(" AND ")}
    AND (json_extract(i.data,'$.subject') IS NULL OR EXISTS (SELECT 1 FROM revisions rv
      WHERE rv.subject=json_extract(i.data,'$.subject') AND rv.deleted=0 AND rv.holder!=''
        AND rv.revision=json_extract(i.data,'$.revision') AND rv.holder=json_extract(i.data,'$.holder')))
    AND i.text IS NOT NULL AND i.text!='' AND NOT EXISTS(SELECT 1 FROM revisions rv WHERE rv.subject=?2||':message:'||i.source_id AND rv.deleted=1)`;
  const target = chat
    ? `json_extract(s.target,'$.address.app_id')=?4 AND
    ((json_extract(s.target,'$.address.open_id')=?3 AND json_type(s.target,'$.address.chat_id') IS NULL)
      OR (json_type(s.target,'$.address.open_id') IS NULL AND json_extract(s.target,'$.address.chat_id')=json_extract(i.reply_to,'$.address.chat_id')))
    AND (json_type(s.target,'$.address.visible_to') IS NULL OR json_extract(s.target,'$.address.visible_to')=?3)
    AND json_type(s.target,'$.address.thread_id') IS NULL`
    : "json_extract(s.target,'$.address.session')=?1";
  // Only plain messages entered directly by the owner, and confirmed replies derived from such a turn.
  // A later native answer can paraphrase a protected reply, a quote, or a previous tool result.
  // Retained turns whose input disappeared cannot prove the audience of that later answer.
  const source = `WITH eligible AS (SELECT i.* FROM inbox i WHERE ${input}),
    rows AS (SELECT 'p:'||i.id AS local, i.received_at AS at, 'person' AS author, i.text, i.id AS inbound, NULL AS run_id FROM eligible i
      UNION ALL SELECT 'a:'||s.outbox_id,s.sent_at,'agent',s.text,NULL,s.run_id FROM said s
      JOIN sessions ss ON ss.id=s.session_id AND ss.session_key=?1
      WHERE s.restricted=0 AND (s.person IS NULL OR s.person=?3) AND s.text!='' AND s.reads='[]' AND json_extract(s.target,'$.connector')=?2
      AND EXISTS(SELECT 1 FROM runs r WHERE r.id=s.run_id AND r.status='done')
      AND EXISTS(SELECT 1 FROM eligible i WHERE i.run_id=s.run_id AND ${target})
      AND NOT EXISTS(SELECT 1 FROM inbox x WHERE x.run_id=s.run_id AND x.id NOT IN (SELECT id FROM eligible))
      AND NOT EXISTS(SELECT 1 FROM revisions rv WHERE rv.subject=s.receipt_subject)
      AND NOT EXISTS(SELECT 1 FROM said prior WHERE prior.session_id=s.session_id AND prior.sent_at<=s.sent_at AND prior.restricted IS NOT 0)
      AND NOT EXISTS(SELECT 1 FROM items it JOIN runs seen ON seen.id=it.run_id
        WHERE it.session_id=s.session_id AND seen.started_at<=s.sent_at AND (it.outside!=0 OR
        (json_extract(it.item,'$.type')='function_call' AND json_extract(it.item,'$.name')!='send_message')))
      AND NOT EXISTS(SELECT 1 FROM runs seen WHERE seen.session_id=s.session_id AND seen.started_at<=s.sent_at
        AND NOT EXISTS (SELECT 1 FROM inbox basis WHERE basis.run_id=seen.id))
      AND NOT EXISTS(SELECT 1 FROM inbox prior WHERE prior.session_key=?1 AND prior.run_id IS NOT NULL
        AND prior.received_at<=s.sent_at AND prior.id NOT IN (SELECT id FROM eligible))
      AND NOT EXISTS(SELECT 1 FROM private_history_inputs h JOIN runs seen ON seen.id=h.run
        WHERE seen.session_id=s.session_id AND seen.started_at<=s.sent_at AND
          (h.consent!=?7 OR h.revision!=?8 OR h.expires<=?9))
      UNION ALL SELECT 'q:'||q.id,q.sent_at,'agent',
        CASE WHEN q.closed IS NULL THEN '有一项确认等待在原对话中处理。' ELSE '原对话中的确认已结束。' END,NULL,q.run_id
      FROM outbox q WHERE q.status='sent' AND q.ask IS NOT NULL AND json_extract(q.target,'$.connector')=?2
        AND EXISTS(SELECT 1 FROM eligible i WHERE ${target.replaceAll("s.target", "q.target")})
        AND NOT EXISTS(SELECT 1 FROM revisions rv WHERE rv.subject=json_extract(q.receipt,'$.subject')))
    SELECT rows.*, coalesce(d.seq,0) AS seq,
      (SELECT min(h.expires) FROM private_history_inputs h JOIN runs observed ON observed.id=h.run
        JOIN runs answering ON answering.id=rows.run_id AND answering.session_id=observed.session_id
        WHERE observed.started_at<=rows.at) AS dependency_expiry FROM rows LEFT JOIN private_history_arrivals d ON d.message=rows.local`;
  watchPrivateHistory(store);
  const version = privateHistoryVersion(store);
  const high = store.rows<{ n: number }>(
    "SELECT coalesce(max(seq),0) AS n FROM private_history_arrivals",
  )[0].n;
  const after = "after" in pos;
  const recorded = !!store.turns;
  const joins = recorded
    ? `LEFT JOIN turn_origins origin ON (origin.kind='inbound' AND origin.source=cast(p.inbound as text)) OR (origin.kind='run' AND origin.source=p.run_id)
    LEFT JOIN turn_runs first ON first.id=origin.turn LEFT JOIN turn_runs t ON t.id=coalesce(first.merged_into,first.id)`
    : "";
  const cols = recorded ? ",t.id AS turn_id,t.started,t.ended,t.reason,t.outcome" : "";
  const args = [
    session,
    entry.issuer,
    entry.subject,
    app,
    org,
    Date.now() - HISTORY_KEPT_MS,
    proof?.consent ?? "",
    proof?.revision ?? -1,
    Date.now(),
    ...(after ? [pos.after] : [pos.before?.at ?? Number.MAX_SAFE_INTEGER, pos.before?.id ?? ""]),
    limit + 1,
    ...(turn ? [turn] : []),
  ];
  const sql = `SELECT p.*${cols} FROM (${source}) p ${joins} WHERE p.at>=?6 AND
    ${after ? "p.seq>?10" : "(p.at,p.local)<(?10,?11)"} ${turn ? "AND t.id=?" + args.length : ""}
    ORDER BY ${after ? "p.seq ASC" : "p.at DESC,p.local DESC"} LIMIT ?${after ? 11 : 12}`;
  const records = store.rows(sql, ...args);
  const messages: SharedMessage[] = records.slice(0, limit).map((r) => ({
    id: entry.issuer + ":" + r.local,
    source: chat ? "feishu" : "web",
    text: r.text,
    author: r.author,
    at: r.at,
    seq: r.seq,
    quote: null,
    expires_at: Math.min(r.at + HISTORY_KEPT_MS, r.dependency_expiry ?? Infinity),
    ...(recorded && {
      run: r.turn_id
        ? {
            turn_id: r.turn_id,
            scope: store.scopeName(),
            outcome: r.outcome,
            reason_code: r.reason,
            started_at: r.started,
            ended_at: r.ended,
          }
        : null,
    }),
  }));
  return {
    messages,
    more: records.length > limit,
    high,
    version,
    contentVersion: privateContentVersion(store),
  };
}
