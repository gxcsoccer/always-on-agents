import { digest } from "../connectors/declarations/content";
import type { ConnectorViewer } from "../connector-viewer";
import { viewerChatEntry } from "../connector-viewer";
import type { GroupMessage } from "../channel-directory-types";
import type { WebRunReference } from "../run-panel";
import { HISTORY_KEPT_MS } from "./history";
import type { BrainStore } from "./store";
import { definitions, has, workflowName } from "./workflow-records";
import { groupReportCandidates, type ReportEvidence } from "./group-reports";
import type { GroupReportAccess } from "../group-report-access";

type PageMark = { before: number; ceiling: number };
type Stored = {
  seq: number;
  token: string;
  parent: string | null;
  at: number;
  who: "person" | "agent";
  text: string | null;
  delivery: "unconfirmed" | "failed" | null;
  run: string | null;
  outbox: number | null;
  sender: string | null;
};
type PageRow = { message: GroupMessage; timerId?: string; sender?: string };
type PageResult = { items: PageRow[]; ceiling: number; before: number | null };
const empty: PageResult = { items: [], ceiling: 0, before: null };

/** A stable position is allocated on first visibility. The native event still owns all words.
 * Delivery recovery updates one row, and removal of the source also removes its position. */
function timeline(s: BrainStore) {
  if (has(s, "group_message_order")) return;
  s.transaction(() => {
    s.sql.exec(`CREATE TABLE group_message_order (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, side TEXT NOT NULL, source INTEGER NOT NULL,
      token TEXT NOT NULL DEFAULT (hex(randomblob(16))), at INTEGER NOT NULL, UNIQUE(side,source));
      CREATE TRIGGER group_message_in AFTER INSERT ON inbox
      WHEN NEW.kind='message' AND json_extract(NEW.data,'$.group')=1 AND json_extract(NEW.principal,'$.explicit')=1 BEGIN
        INSERT OR IGNORE INTO group_message_order(side,source,at) VALUES('in',NEW.id,NEW.received_at);
      END;
      CREATE TRIGGER group_message_first_out AFTER INSERT ON outbox
      WHEN NEW.status IN ('sent','unverified','dead') AND json_type(NEW.target,'$.address.chat_id')='text' BEGIN
        INSERT OR IGNORE INTO group_message_order(side,source,at) VALUES('out',NEW.id,coalesce(NEW.sent_at,NEW.created_at));
      END;
      CREATE TRIGGER group_message_out AFTER UPDATE OF status ON outbox
      WHEN NEW.status IN ('sent','unverified','dead') AND json_type(NEW.target,'$.address.chat_id')='text'
      BEGIN
        INSERT OR IGNORE INTO group_message_order(side,source,at) VALUES('out',NEW.id,coalesce(NEW.sent_at,cast(unixepoch('subsec')*1000 as integer)));
      END;
      CREATE TRIGGER group_message_prune_in AFTER DELETE ON inbox BEGIN DELETE FROM group_message_order WHERE side='in' AND source=OLD.id; END;
      CREATE TRIGGER group_message_prune_out AFTER DELETE ON outbox BEGIN DELETE FROM group_message_order WHERE side='out' AND source=OLD.id; END;`);
    s.sql.exec(`INSERT OR IGNORE INTO group_message_order(side,source,at)
      SELECT side,source,at FROM (
        SELECT 'in' AS side,id AS source,received_at AS at FROM inbox WHERE kind='message'
        AND json_extract(data,'$.group')=1 AND json_extract(principal,'$.explicit')=1
        UNION ALL SELECT 'out',id,coalesce(sent_at,created_at) FROM outbox
        WHERE status IN ('sent','unverified','dead') AND json_type(target,'$.address.chat_id')='text'
      ) ORDER BY at,side,source`);
  });
}

/** A target without its original audience or with a personal recipient is never a group post. */
const wholeGroup = `json_extract(o.target,'$.connector')=?2
  AND json_extract(o.target,'$.address.app_id')=?3 AND json_extract(o.target,'$.address.chat_id')=?4
  AND json_type(o.target,'$.address.visible_to') IS NULL AND json_type(o.target,'$.address.open_id') IS NULL
  AND o.ask IS NULL AND o.interaction IS NULL AND o.review IS NULL`;

/** Eligibility is applied before keyset pagination. An excluded row contributes no count,
 * continuation, or parent handle. No archive/ambient text is used to reconstruct a source. */
export async function groupConversation(
  s: BrainStore,
  viewer: ConnectorViewer,
  realm: string,
  since: number,
  mark: PageMark | undefined,
  limit: number,
  access: Pick<GroupReportAccess, "repositories">,
): Promise<PageResult> {
  const scope = s.scope(),
    chat = viewerChatEntry(viewer);
  if (
    scope.kind !== "chat" ||
    scope.tenant !== viewer.tenant ||
    !chat ||
    chat.realm !== realm ||
    !Number.isSafeInteger(since) ||
    since <= 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 20
  )
    return empty;
  const [app, organization] = JSON.parse(realm) as [string, string];
  timeline(s);
  const ceiling =
    mark?.ceiling ??
    s.rows<{ n: number }>("SELECT coalesce(max(seq),0) AS n FROM group_message_order")[0].n;
  const sinceAt = Math.max(since, Date.now() - HISTORY_KEPT_MS);
  const before = mark?.before ?? Number.MAX_SAFE_INTEGER;
  const candidates = () => groupReportCandidates(s, realm, chat.issuer, app, sinceAt, Math.min(ceiling, before - 1));
  const refused = s.turns
    ? "(SELECT p.receipt FROM spans p WHERE p.outbound_id=cast(o.id AS TEXT) AND p.receipt IS NOT NULL ORDER BY p.started_at DESC,p.rowid DESC LIMIT 1)"
    : "NULL";
  // Track each native root so a newer reply to an older report gets the same disclosure check.
  const select = (ids: number[], upper: number, count: number) => s.rows<Stored & { roots: string }>(
    `WITH RECURSIVE
    people AS (
      SELECT k.seq,k.token,k.at,'person' AS who,i.text,NULL AS delivery,NULL AS run,json_extract(i.principal,'$.id') AS sender,
        i.source||':message:'||i.source_id AS subject,
        CASE WHEN json_extract(i.data,'$.replied_directly')=1 THEN json_extract(i.data,'$.replies_to') END AS parent,
        coalesce(json_extract(i.data,'$.mentioned_agent'),0)=1 AS root
      FROM group_message_order k JOIN inbox i ON k.side='in' AND i.id=k.source
      WHERE k.seq<=?1 AND i.source=?2 AND json_extract(i.data,'$.origin.app_id')=?3
      AND json_extract(i.data,'$.chat_id')=?4 AND json_extract(i.data,'$.origin.tenant_key')=?5
      AND json_extract(i.data,'$.written_at')>=?6 AND json_extract(i.data,'$.written_at')<=k.at
      AND json_extract(i.principal,'$.kind')='human' AND json_extract(i.principal,'$.explicit')=1
      AND coalesce(json_extract(i.principal,'$.unlinked'),0)=0 AND json_type(i.reply_to,'$.address.open_id') IS NULL
      AND json_extract(i.data,'$.group')=1 AND i.kind='message' AND i.text IS NOT NULL AND i.text!=''
      AND json_type(i.data,'$.ambient') IS NULL AND json_type(i.data,'$.routed_from') IS NULL
      AND json_type(i.data,'$.question') IS NULL AND json_type(i.data,'$.about_question') IS NULL
      AND json_type(i.data,'$.card') IS NULL AND json_type(i.data,'$.reply_only') IS NULL
      AND json_extract(i.reply_to,'$.connector')=i.source AND json_extract(i.reply_to,'$.address.chat_id')=?4
      AND json_extract(i.reply_to,'$.address.app_id')=?3 AND json_type(i.reply_to,'$.address.visible_to') IS NULL
      AND i.status!='dropped'
      AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=i.source||':message:'||i.source_id AND r.deleted=1)
    ), replies AS (
      SELECT k.seq,k.token,k.at,'agent' AS who,
        CASE WHEN o.status='sent' THEN o.text END AS text,
        CASE WHEN o.status='unverified' THEN 'unconfirmed' WHEN o.status='dead' AND ${refused}='refused' THEN 'failed'
             WHEN o.status='dead' AND ${refused}='unconfirmed' THEN 'unconfirmed' END AS delivery,
        o.idem AS run,NULL AS sender, a.receipt_subject AS subject,
        coalesce(a.in_reply_to, ?2||':message:'||json_extract(o.target,'$.address.message_id')) AS parent,0 AS root
      FROM group_message_order k JOIN outbox o ON k.side='out' AND o.id=k.source
      LEFT JOIN group_answers a ON a.outbox_id=o.id
      WHERE k.seq<=?1 AND k.at>=?6 AND o.created_at>=?6 AND ${wholeGroup} AND o.authored=1 AND o.run_id IS NOT NULL
      AND (o.idem LIKE 'msg:%' OR o.idem LIKE 'answer:%') AND o.private=0 AND o.guard IS NULL
      AND (o.reads IS NULL OR o.reads='[]')
      AND ((o.status='sent' AND a.restricted=0 AND a.receipt_subject IS NOT NULL AND a.receipt_subject=json_extract(o.receipt,'$.subject')
        AND o.text!='' AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=a.receipt_subject AND r.deleted=1))
        OR o.status='unverified' OR (o.status='dead' AND ${refused} IN ('refused','unconfirmed')))
    ), reports AS (
      SELECT k.seq,k.token,k.at,'agent' AS who,o.text,NULL AS delivery,o.idem AS run,NULL AS sender,
        json_extract(o.receipt,'$.subject') AS subject,NULL AS parent,1 AS root
      FROM json_each(?9) accepted JOIN outbox o ON o.id=accepted.value
      JOIN group_message_order k ON k.side='out' AND k.source=o.id
      WHERE o.status='sent' AND o.text!='' AND ${wholeGroup}
        AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=json_extract(o.receipt,'$.subject') AND r.deleted=1)
    ), events AS (SELECT * FROM people UNION ALL SELECT * FROM replies WHERE seq NOT IN (SELECT seq FROM reports)
                  UNION ALL SELECT * FROM reports),
    admitted(seq, origin) AS (
      SELECT e.seq,coalesce((SELECT k.source FROM reports r JOIN group_message_order k ON k.seq=r.seq WHERE r.seq=e.seq),0)
      FROM events e WHERE e.root=1
      UNION SELECT child.seq,admitted.origin FROM admitted JOIN events parent ON parent.seq=admitted.seq
        JOIN events child ON child.parent=parent.subject AND child.who<>parent.who AND child.seq>parent.seq
    )
    SELECT e.seq,e.token,e.at,e.who,e.text,e.delivery,e.run,e.sender,json_group_array(DISTINCT a.origin) AS roots,
      (SELECT source FROM group_message_order WHERE seq=e.seq AND side='out') AS outbox,
      (SELECT p.token FROM events p JOIN admitted ap ON ap.seq=p.seq WHERE p.subject=e.parent AND p.who<>e.who AND p.seq<e.seq LIMIT 1) AS parent
    FROM events e JOIN admitted a ON a.seq=e.seq WHERE e.seq<?7 GROUP BY e.seq ORDER BY e.seq DESC LIMIT ?8`,
    ceiling,
    chat.issuer,
    app,
    scope.id,
    organization,
    sinceAt,
    upper,
    count,
    JSON.stringify(ids),
  );
  const original = candidates();
  const proved = new Map<number, ReportEvidence[]>();
  const checked = new Set<number>();
  const possible = [...original.keys()];
  let next = before;
  let admittedCount = 0;
  let deferred: number | null = null;
  // Walk candidates newest first. Only a root needed by this page may spend provider calls.
  scan: while (admittedCount <= limit) {
    const batch = select(possible, next, limit + 1);
    for (const row of batch) {
      const roots = JSON.parse(row.roots) as number[];
      for (const root of roots) {
        if (!root || checked.has(root)) continue;
        const verified = [];
        for (const evidence of original.get(root) ?? []) {
          const allowed = evidence.repositories.length ? await access.repositories(evidence.repositories) : true;
          if (allowed === "next_page") {
            deferred = row.seq + 1;
            break scan;
          }
          if (allowed) verified.push(evidence);
        }
        if (verified.length) proved.set(root, verified);
        checked.add(root);
      }
      if (roots.some(root => !root || proved.has(root))) admittedCount++;
      next = row.seq;
      if (admittedCount > limit) break scan;
    }
    if (batch.length <= limit) break;
  }
  // Recheck the native records after the last provider call, before exposing any words.
  const reports = new Map<number, ReportEvidence["binding"] | null>();
  for (const [id, current] of candidates()) {
    const matches = current.filter(row => proved.get(id)?.some(prior => prior.version === row.version));
    if (matches.length) {
      const binding = matches[0].binding;
      reports.set(id, matches.every(row => row.binding.kind === binding.kind && row.binding.id === binding.id) ? binding : null);
    }
  }
  const selected = select([...reports.keys()], before, limit + 1).filter(row => deferred === null || row.seq >= deferred);
  const rows = selected.slice(0, limit).reverse();
  const rowId = (key: string) => digest(JSON.stringify([viewer.tenant, viewer.entry, key]));
  const items = await Promise.all(
    rows.map(async (item): Promise<PageRow> => {
      const coords = {
        id: await rowId(item.token),
        at: item.at,
        ...(item.parent && { replyTo: await rowId(item.parent) }),
      };
      if (item.who === "person")
        return { message: { ...coords, kind: "message", author: "person", senderName: "群成员", text: item.text }, ...(item.sender && { sender: item.sender }) };
      const run = s.turns ? { run: reference(s, item.run, realm) } : {};
      if (item.delivery)
        return { message: { ...coords, kind: "delivery", author: "agent", state: item.delivery, ...run } };
      const message: GroupMessage = { ...coords, kind: "message", author: "agent", text: item.text, ...run };
      const binding = item.outbox === null ? null : reports.get(item.outbox);
      if (binding?.kind === "workflow" && definitions(s, binding.id).length) {
        // The report proof already matched the current native definition to this exact group and realm.
        const name = workflowName(s, binding.id);
        message.triggerLabel = name === binding.id ? "工作流触发" : "工作流「" + name + "」触发";
      }
      return { message, ...(binding?.kind === "timer" && { timerId: binding.id }) };
    }),
  );
  return { items, ceiling, before: selected.length > limit ? rows[0].seq : deferred };
}

function reference(s: BrainStore, key: string | null, realm: string): WebRunReference | null {
  if (!key || !s.turns) return null;
  // A run's own reply is kept with the run that wrote it; only a message sent outside a run is linked by its key.
  const run = s.rows<{ run_id: string | null }>("SELECT run_id FROM outbox WHERE idem=?", key)[0]?.run_id;
  const id = s.turns.from("outbox", key) ?? (run ? s.turns.from("run", run) : undefined);
  const turn = id && s.turns.get(id);
  if (!turn) return null;
  const authority = s.turns.authority(turn, s.scope());
  if (
    authority.entry?.issuer !== "feishu" ||
    authority.entry.realm !== realm ||
    s.stops
      .inputs(turn.id)
      .some(
        (input) => input.entry?.realm !== realm || input.entry.issuer !== authority.entry?.issuer,
      )
  )
    return null;
  return {
    scope: s.scopeName(),
    turn_id: turn.id,
    outcome: turn.outcome,
    reason_code: turn.reason,
    started_at: turn.started,
    ended_at: turn.ended,
  };
}
