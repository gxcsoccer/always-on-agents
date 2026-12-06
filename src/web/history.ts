import type { ReasonCode, RunOutcome, WebRunReference } from "../run-panel";
import type { BrainStore } from "../brain/store";
import { privateSessionKey } from "../events";

export const webSessionKey = privateSessionKey("web", {});
export type { RunReference, WebRunReference } from "../run-panel";
export interface ChatMessage {
  id: string;
  author: "person" | "agent";
  text: string;
  at: number;
  quote: string | null;
  seq: number;
  /** Absent with recording off. Null when the visible message has no retained turn. */
  run?: WebRunReference | null;
}
// Both sides are visible only in this person's web conversation. Draft, withdrawn and undelivered
// answers aren't messages the person received. Keep the existing Brain retention policy.
const visible = `SELECT 'p:' || source_id AS id, 'person' AS author, text, received_at AS at,
    json_extract(data, '$.quote_preview') AS quote, 'web:message:' || source_id AS subject
  FROM inbox WHERE source = 'web' AND kind = 'message' AND session_key = ?1
  UNION ALL SELECT 'a:' || id, 'agent', coalesce(nullif(text,''),(
    SELECT a.text FROM said a JOIN web_repository_turns w ON w.run=a.run_id
    WHERE a.outbox_id=outbox.id AND a.target=outbox.target AND w.public_read=1 AND w.other_tool=0
      AND a.reads='[]' AND outbox.guard IS NULL AND outbox.continuation IS NULL
  ),text), sent_at, NULL, json_extract(receipt, '$.subject') FROM outbox
  WHERE json_extract(target,'$.connector') = 'web' AND json_extract(target,'$.address.session') = ?1 AND status = 'sent'`;

// Install only on Brains used for web chat. The cursor advances when a message becomes visible,
// including a delayed delivery or a send in the same millisecond as the preceding poll.
const ready = new WeakSet<BrainStore>();
export function ensureWebTimeline(store: BrainStore) {
  if (ready.has(store)) return;
  // The web connector delivers by pull. Only an already delivered answer whose tools were public reads
  // can reuse the copy in said after the generic outbox has scrubbed its working text.
  store.sql.exec(`CREATE TABLE IF NOT EXISTS web_repository_turns (
    run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, public_read INTEGER NOT NULL DEFAULT 0,
    other_tool INTEGER NOT NULL DEFAULT 0)`);
  if (
    !store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='web_timeline'").length
  ) {
    store.transaction(() => {
      store.sql
        .exec(`CREATE TABLE web_timeline (seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT UNIQUE NOT NULL);
        CREATE TRIGGER web_in AFTER INSERT ON inbox WHEN NEW.source='web' AND NEW.kind='message' BEGIN
          INSERT INTO web_timeline(message) VALUES ('p:' || NEW.source_id);
        END;
        CREATE TRIGGER web_sent AFTER UPDATE OF status ON outbox WHEN NEW.status='sent' AND json_extract(NEW.target,'$.connector')='web' BEGIN
          INSERT OR IGNORE INTO web_timeline(message) VALUES ('a:' || NEW.id);
        END;
        CREATE TRIGGER web_prune_in AFTER DELETE ON inbox WHEN OLD.source='web' BEGIN
          DELETE FROM web_timeline WHERE message='p:' || OLD.source_id;
        END;
        CREATE TRIGGER web_prune_out AFTER DELETE ON outbox WHEN json_extract(OLD.target,'$.connector')='web' BEGIN
          DELETE FROM web_timeline WHERE message='a:' || OLD.id;
        END;`);
      store.sql.exec(
        `INSERT INTO web_timeline(message) SELECT id FROM (${visible}) ORDER BY at, id`,
        webSessionKey,
      );
    });
  }
  store.sql.exec(
    "CREATE TABLE IF NOT EXISTS web_work_notes (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)",
  );
  store.sql
    .exec(`CREATE TABLE IF NOT EXISTS web_member_messages (event INTEGER PRIMARY KEY REFERENCES inbox(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS web_spans (id TEXT PRIMARY KEY, ref TEXT NOT NULL, traceId TEXT NOT NULL, name TEXT NOT NULL, start INTEGER NOT NULL, duration INTEGER NOT NULL,state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS web_card_receipts (outbox_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TRIGGER IF NOT EXISTS web_card_closed AFTER UPDATE OF closed ON outbox WHEN OLD.closed IS NULL AND NEW.closed IS NOT NULL AND json_extract(NEW.target,'$.connector')='web' BEGIN
      INSERT OR IGNORE INTO web_card_receipts VALUES (NEW.id,CAST(unixepoch('subsec') * 1000 AS INTEGER));
    END;
    CREATE TRIGGER IF NOT EXISTS web_card_pruned AFTER DELETE ON outbox BEGIN DELETE FROM web_card_receipts WHERE outbox_id=OLD.id; END;
    CREATE INDEX IF NOT EXISTS web_spans_ref ON web_spans(ref);
    CREATE TRIGGER IF NOT EXISTS web_prune_work AFTER DELETE ON tasks BEGIN DELETE FROM web_work_notes WHERE task_id=OLD.id; DELETE FROM web_spans WHERE ref=OLD.id; END;
    CREATE TRIGGER IF NOT EXISTS web_prune_spans AFTER DELETE ON inbox WHEN OLD.source='web' BEGIN DELETE FROM web_spans WHERE ref=OLD.source_id; END;`);
  ready.add(store);
}

export function webMessages(
  store: BrainStore,
  direction: "before" | "after",
  cursor: number | null,
) {
  ensureWebTimeline(store);
  const ascending = direction === "after";
  const comparison = ascending ? ">" : "<";
  const order = ascending ? "ASC" : "DESC";
  const page = `SELECT id, author, text, at, quote, seq FROM (${visible}) JOIN web_timeline ON message=id
    WHERE ?2 IS NULL OR seq ${comparison} ?2 ORDER BY seq ${order} LIMIT 51`;
  let rows: ChatMessage[];
  if (store.turns) {
    // Only join the already visible page. Old messages and system notices can lack a proved turn.
    type Record = ChatMessage & { turn_id:string|null; outcome:RunOutcome; reason_code:ReasonCode; started:number; ended:number|null };
    const scope = store.scopeName();
    const found = store.rows<Record>(`SELECT page.*,t.id AS turn_id,t.outcome,t.reason AS reason_code,t.started,t.ended FROM (${page}) page
      LEFT JOIN inbox i ON page.author='person' AND i.source='web' AND i.source_id=substr(page.id,3)
      LEFT JOIN turn_origins inbound ON inbound.kind='inbound' AND inbound.source=CAST(i.id AS TEXT)
      LEFT JOIN outbox o ON page.author='agent' AND o.id=CAST(substr(page.id,3) AS INTEGER)
      LEFT JOIN turn_origins native ON native.kind='run' AND native.source=o.run_id
      LEFT JOIN turn_origins delivery ON delivery.kind='outbox' AND delivery.source=o.idem
      LEFT JOIN turn_origins request ON request.kind='request' AND request.source=o.continuation
      LEFT JOIN turn_runs original ON original.id=coalesce(inbound.turn,native.turn,delivery.turn,request.turn)
      LEFT JOIN turn_runs t ON t.id=coalesce(original.merged_into,original.id) ORDER BY page.seq ${order}`,webSessionKey,cursor);
    rows = found.map(({turn_id,outcome,reason_code,started,ended,...message}) => ({
      ...message, run: turn_id ? {turn_id,scope,outcome,reason_code,started_at:started,ended_at:ended} : null,
    }));
  } else {
    rows = store.rows<ChatMessage>(page,webSessionKey,cursor);
  }
  const messages = rows.slice(0, 50);
  return { messages: ascending ? messages : messages.reverse(), more: rows.length > 50 };
}

export function webQuote(store: BrainStore, id: string) {
  return (
    store.rows<{ text: string; subject: string }>(
      `SELECT text, subject FROM (${visible}) WHERE id = ?2`,
      webSessionKey,
      id,
    )[0] ?? null
  );
}
