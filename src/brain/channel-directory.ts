import { privateSessionKey, type Target } from "../events";
import { githubEntry } from "../connectors/github-viewer";
import {
  entryKey,
  type DirectoryChange,
  type DirectoryOrigin,
} from "../channel-directory-index";
import type { Entry } from "../connectors/declarations";
import type { BrainStore, InboxRow } from "./store";
import { definitions, type Confirmed } from "./workflow-records";
import { workIndex } from "./directory-works";

const webSession = privateSessionKey("web", {});
const batch = 64;

function json<T>(value?: string | null): T | undefined {
  try {
    return value ? JSON.parse(value) : undefined;
  } catch {
    return undefined;
  }
}

/** The private channel and exact realm come from the native source, even in a shared user Brain. */
export function room(
  store: BrainStore,
  session: string,
  entry: Entry,
): DirectoryOrigin | null {
  const { tenant, kind, id } = store.scope();
  if (entry.issuer === "web")
    return kind === "user" &&
      id === entry.subject &&
      entry.realm === tenant &&
      session === webSession
      ? { channel: "web", entry }
      : null;
  const who = githubEntry(tenant, entry);
  if (!who) return null;
  if (kind === "chat" && (session === "chat" || session.startsWith("thread:")))
    return { channel: "feishu_group", realm: entry.realm };
  return kind === "user" &&
    entry.subject === id &&
    session ===
      privateSessionKey("feishu", {
        app_id: who.chat_app_id,
        tenant_key: who.tenant_key,
      })
    ? { channel: "feishu_dm", entry }
    : null;
}

export function timerRoom(
  store: BrainStore,
  id: string,
): DirectoryOrigin | null {
  const row = store.rows<{ session_key: string; target: string | null; delegation: string | null }>(
    `SELECT t.session_key,w.target,t.delegation FROM timers t
    JOIN timer_where w ON w.timer_id=t.id WHERE t.id=? AND w.before=0
    AND json_extract(t.data,'$.task_id') IS NULL`,
    id,
  )[0];
  if (!row) return null;
  const target = json<Target>(row.target),
    scope = store.scope();
  if (target?.connector === "web" && target.address?.session === webSession)
    return room(store, row.session_key, {
      issuer: "web",
      realm: scope.tenant,
      subject: scope.id,
    });
  if (
    target?.connector !== "feishu" ||
    !target.address?.app_id ||
    !target.address.chat_id
  )
    return null;
  // A chat ID alone cannot distinguish two realms. Use the verified activity that established this destination.
  const realms = store.rows("SELECT 1 FROM sqlite_master WHERE name='directory_destinations' AND type='table'").length
    ? store.rows<{realm:string}>("SELECT realm FROM directory_destinations WHERE app=? AND chat=? LIMIT 2", target.address.app_id, target.address.chat_id) : [];
  // A pre-directory timer may itself record the exact Feishu realm and original recipient.
  const d = row.delegation && json<{connector:string;origin:Record<string,string>;place:string|null}>(row.delegation);
  if (!realms.length && d && d.connector === "feishu" && d.place === row.target &&
      d.origin?.app_id === target.address.app_id && d.origin.tenant_key) {
    realms.push({ realm: JSON.stringify([d.origin.app_id, d.origin.tenant_key]) });
  }
  if (!realms.length) {
    // Historical timers can predate both delegation and directory capture. Require evidence from
    // the connector for the exact original message address or exact private session.
    const found = store.rows<{realm:string}>(`SELECT DISTINCT json_array(json_extract(data,'$.origin.app_id'),
      json_extract(data,'$.origin.tenant_key')) AS realm FROM inbox WHERE source='feishu' AND kind='message'
      AND session_key=? AND reply_to=? AND json_extract(data,'$.origin.app_id')=?
      AND json_type(data,'$.origin.tenant_key')='text' AND json_extract(principal,'$.kind')='human'
      AND coalesce(json_extract(principal,'$.unlinked'),0)=0
      AND (json_extract(data,'$.group')=1 OR json_extract(data,'$.direct')=1) LIMIT 2`,row.session_key,row.target,target.address.app_id);
    realms.push(...found);
  }
  if (
    realms.length !== 1 ||
    (scope.kind === "chat" && target.address.chat_id !== scope.id)
  )
    return null;
  return room(store, row.session_key, {
    issuer: "feishu",
    realm: realms[0].realm,
    subject: scope.id,
  });
}

export function workflowRoom(
  store: BrainStore,
  def: Confirmed,
): DirectoryOrigin | null {
  const actor = def.active.spec.setter;
  const where = json<unknown>(actor.place);
  if (
    actor.tenant !== store.scope().tenant ||
    !Array.isArray(where) ||
    where.length !== 2 ||
    where[0] !== store.scopeName() ||
    typeof where[1] !== "string"
  )
    return null;
  return room(store, where[1], actor.entry);
}

type Pending = {
  rev: number;
  kind: DirectoryChange["kind"];
  id: string;
  payload: string | null;
};
type Presence = Extract<DirectoryChange, { kind: "presence" }>;
const watched = [
  ["timers", "timer", "id"],
  ["timer_where", "timer", "timer_id"],
  ["team_workflows", "workflow", "id"],
] as const;

/** The outbox revision is allocated in the same transaction as the owner's native write.
 * Replacing one key coalesces retries. A late acknowledgement only deletes the revision it sent. */
export class BrainChannelDirectory {
  constructor(private store: BrainStore, readonly works = false) {
    const sql = store.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS directory_outbox(
      rev INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,id TEXT NOT NULL,payload TEXT,at INTEGER NOT NULL DEFAULT (unixepoch()*1000),UNIQUE(kind,id));
      CREATE TABLE IF NOT EXISTS directory_presence_queued(person TEXT PRIMARY KEY,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS directory_destinations(app TEXT NOT NULL,chat TEXT NOT NULL,realm TEXT NOT NULL,PRIMARY KEY(app,chat,realm));
      CREATE TABLE IF NOT EXISTS directory_scan(source TEXT PRIMARY KEY, position TEXT);
      CREATE TABLE IF NOT EXISTS directory_published(kind TEXT NOT NULL,id TEXT NOT NULL,PRIMARY KEY(kind,id));
      CREATE TABLE IF NOT EXISTS team_workflows (tenant TEXT, kind TEXT, id TEXT, value TEXT NOT NULL, PRIMARY KEY(tenant,kind,id));`);
    for (const [table, kind, key] of watched)
      for (const action of ["INSERT", "UPDATE", "DELETE"]) {
        const row = action === "DELETE" ? "OLD" : "NEW";
        const when =
          kind === "workflow" ? " WHEN " + row + ".kind='definition'" : "";
        sql.exec(`CREATE TRIGGER IF NOT EXISTS directory_${table}_${action} AFTER ${action} ON ${table}${when} BEGIN
        DELETE FROM directory_outbox WHERE kind='${kind}' AND id=${row}.${key};
        INSERT INTO directory_outbox(kind,id) VALUES('${kind}',${row}.${key}); END;`);
      }
    if (works) this.captureWorks();
    else BrainChannelDirectory.stopWorks(store);
    if (!store.meta("directory_capturing")) {
      sql.exec(
        "INSERT OR IGNORE INTO directory_outbox(kind,id) SELECT kind,id FROM directory_published WHERE kind IN ('timer','workflow')",
      );
      store.setMeta("directory_capturing", "1");
    }
  }

  private captureWorks() {
    const s = this.store;
    const watch = (table: string, changes: (row: string) => [string, string][], name = table) => {
      for (const action of ["INSERT", "DELETE", "UPDATE"]) {
        const refs = action === "UPDATE" ? ["OLD", "NEW"] : [action === "DELETE" ? "OLD" : "NEW"];
        const statements = refs
          .flatMap((row) => changes(row))
          .map(
            ([kind, query]) =>
              "DELETE FROM directory_outbox WHERE kind='" +
              kind +
              "' AND id IN (" +
              query +
              ");" +
              "INSERT INTO directory_outbox(kind,id) SELECT DISTINCT '" +
              kind +
              "',id FROM (" +
              query +
              ") WHERE id IS NOT NULL;",
          );
        s.sql.exec(
          "CREATE TRIGGER IF NOT EXISTS work_directory_" +
            name +
            "_" +
            action +
            " AFTER " +
            action +
            " ON " +
            table +
            " BEGIN " +
            statements.join(" ") +
            " END",
        );
      }
    };
    watch("tasks", (r) => [["task", "SELECT " + r + ".id AS id"]]);
    for (const tab of ["task_where", "task_run", "unsettled"])
      watch(tab, (r) => [["task", "SELECT " + r + ".task_id AS id"]]);
    s.sql.exec(
      "CREATE INDEX IF NOT EXISTS work_open_ask ON tasks(json_extract(pending,'$.ask')) WHERE pending IS NOT NULL",
    );
    watch("outbox", (r) => [
      [
        "task",
        "SELECT id FROM tasks WHERE pending IS NOT NULL AND json_extract(pending,'$.ask')=" +
          r +
          ".idem",
      ],
    ]);
    watch("inbox", (r) => [
      [
        "task",
        "SELECT id FROM tasks WHERE " +
          r +
          ".source='web' AND pending IS NOT NULL AND json_extract(pending,'$.ask')=substr(" +
          r +
          ".source_id,10) AND " +
          r +
          ".source_id LIKE 'decision:%'",
      ],
    ]);
    if (s.turns) {
      const cardTurns = `SELECT coalesce(m.merged_into,m.id) AS id FROM continuations c
        JOIN turn_origins o ON o.kind='request' AND o.source=c.id JOIN turn_runs m ON m.id=o.turn`;
      // Existing databases already have the task-card trigger. Install a separate turn-card trigger and repair its index.
      const first = !s.rows("SELECT 1 FROM sqlite_master WHERE name='work_directory_continuation_card_INSERT'").length;
      s.sql.exec("CREATE INDEX IF NOT EXISTS work_continuation_card ON continuations(interaction)");
      watch("outbox", row => [["turn", cardTurns+" WHERE c.interaction="+row+".interaction"]], "continuation_card");
      if (first) s.sql.exec("INSERT OR IGNORE INTO directory_outbox(kind,id) SELECT DISTINCT 'turn',id FROM ("+cardTurns+" WHERE c.status='waiting')");
      watch("continuations", (r) => [
        [
          "turn",
          "SELECT coalesce(m.merged_into,m.id) AS id FROM turn_origins o JOIN turn_runs m ON m.id=o.turn WHERE o.kind='request' AND o.source=" +
            r +
            ".id",
        ],
      ]);
      watch("turn_runs", (r) => [
        ["turn", "SELECT " + r + ".id AS id UNION SELECT " + r + ".merged_into"],
      ]);
      watch("turn_origins", (r) => [
        ["task", "SELECT " + r + ".source AS id WHERE " + r + ".kind='task'"],
        ["turn", "SELECT coalesce(merged_into,id) AS id FROM turn_runs WHERE id=" + r + ".turn"],
      ]);
    }
    if (!s.meta("works_capturing")) {
      s.sql.exec(
        "INSERT OR IGNORE INTO directory_outbox(kind,id) SELECT kind,id FROM directory_published WHERE kind IN ('task','turn')",
      );
      s.setMeta("works_capturing", "1");
    }
  }

  private static stopWorks(s: BrainStore) {
    if (!s.meta("works_capturing")) return;
    for (const { name } of s.rows<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name GLOB 'work_directory_*'",
    ))
      s.sql.exec("DROP TRIGGER IF EXISTS " + name);
    s.sql.exec("DELETE FROM directory_scan WHERE source IN ('task','turn')");
    s.sql.exec("DELETE FROM directory_outbox WHERE kind IN ('task','turn')");
    s.sql.exec("DROP INDEX IF EXISTS work_open_ask");
    s.sql.exec("DROP INDEX IF EXISTS work_continuation_card");
    s.sql.exec("DELETE FROM meta WHERE key='works_capturing'");
  }

  static disable(store: BrainStore) {
    this.stopWorks(store);
    if (store.meta("directory_capturing") !== "1") return;
    store.transaction(() => {
      for (const [table] of watched)
        for (const action of ["INSERT", "UPDATE", "DELETE"])
          store.sql.exec(
            "DROP TRIGGER IF EXISTS directory_" + table + "_" + action,
          );
      // On restart rescan native state, including records removed during the off interval.
      store.sql.exec("DELETE FROM directory_scan");
      store.sql.exec("DELETE FROM meta WHERE key='directory_capturing'");
    });
  }

  observe(
    event: Pick<
      InboxRow,
      | "id"
      | "kind"
      | "source"
      | "principal"
      | "data"
      | "session_key"
      | "reply_to"
      | "received_at"
    >,
  ) {
    const principal = json<{ kind: string; id: string; unlinked?: boolean }>(
      event.principal,
    );
    const data = json<{
      direct?: boolean;
      group?: boolean;
      card?: boolean;
      origin?: { app_id: string; tenant_key: string };
      written_at?: number;
    }>(event.data);
    const target = json<Target>(event.reply_to);
    if (
      !principal ||
      principal.kind !== "human" ||
      !principal.id ||
      principal.unlinked ||
      event.kind !== "message" ||
      !data ||
      data.card ||
      !target ||
      target.connector !== event.source
    )
      return;
    const scope = this.store.scope();
    let person: Entry;
    let at = event.received_at;
    if (event.source === "feishu") {
      if (
        !data.origin?.tenant_key ||
        !data.origin.app_id ||
        data.origin.app_id !== target.address.app_id ||
        !target.address.chat_id ||
        !Number.isSafeInteger(data.written_at) ||
        data.written_at! <= 0 ||
        (scope.kind === "chat"
          ? !data.group || target.address.chat_id !== scope.id
          : !data.direct)
      )
        return;
      person = {
        issuer: "feishu",
        realm: JSON.stringify([data.origin.app_id, data.origin.tenant_key]),
        subject: principal.id,
      };
      at = data.written_at!;
    } else if (
      event.source === "web" &&
      data.direct &&
      target.address.session === webSession
    )
      person = { issuer: "web", realm: scope.tenant, subject: principal.id };
    else return;
    const origin = room(this.store, event.session_key, person);
    if (!origin) return;
    if (person.issuer === "feishu") {
      const inserted = this.store.rows(
        "INSERT OR IGNORE INTO directory_destinations VALUES(?,?,?) RETURNING realm",
        target.address.app_id,
        target.address.chat_id,
        person.realm,
      );
      if (inserted.length)
        this.store.sql.exec("DELETE FROM directory_scan WHERE source='timer'");
    }
    const key = entryKey(person);
    const last = this.store.rows<{ at: number }>(
      "SELECT at FROM directory_presence_queued WHERE person=?",
      key,
    )[0]?.at;
    if (last !== undefined && at < last + 300_000) return;
    this.store.sql.exec(
      "INSERT OR REPLACE INTO directory_presence_queued VALUES(?,?)",
      key,
      at,
    );
    const newer = this.store.rows(
      "SELECT 1 FROM directory_outbox WHERE kind='presence' AND id=? AND json_extract(payload,'$.at')>=?",
      key,
      at,
    );
    if (!newer.length)
      this.store.sql.exec(
        "INSERT OR REPLACE INTO directory_outbox(kind,id,payload) VALUES('presence',?,?)",
        key,
        JSON.stringify({ origin, person, at }),
      );
  }

  private scan(source: Pending["kind"]) {
    const cursor = this.store.rows<{ position: string | null }>(
      "SELECT position FROM directory_scan WHERE source=?",
      source,
    )[0];
    if (cursor?.position === null) return;
    const position = cursor?.position ?? "";
    let ids: string[];
    if (source === "presence") {
      const rows = this.store.rows<InboxRow>(
        "SELECT id,kind,source,session_key,principal,data,reply_to,received_at FROM inbox WHERE id>? ORDER BY id LIMIT ?",
        Number(position),
        batch,
      );
      for (const row of rows) this.observe(row);
      ids = rows.map((row) => String(row.id));
    } else {
      const rows =
        source==="task" || source==="turn"
          ? source==="turn" && !this.store.turns ? [] : this.store.rows<{id:string}>(
              "SELECT id FROM "+(source==="task"?"tasks":"turn_runs")+" WHERE id>? ORDER BY id LIMIT ?",position,batch)
          : source === "timer"
          ? this.store.rows<{ id: string }>(
              "SELECT id FROM timers WHERE id>? ORDER BY id LIMIT ?",
              position,
              batch,
            )
          : this.store.rows<{ id: string }>(
              "SELECT id FROM team_workflows WHERE tenant=? AND kind='definition' AND id>? ORDER BY id LIMIT ?",
              this.store.scope().tenant,
              position,
              batch,
            );
      for (const { id } of rows)
        this.store.sql.exec(
          "INSERT OR IGNORE INTO directory_outbox(kind,id) VALUES(?,?)",
          source,
          id,
        );
      ids = rows.map((row) => row.id);
    }
    this.store.sql.exec(
      "INSERT OR REPLACE INTO directory_scan VALUES(?,?)",
      source,
      ids.length === batch ? ids.at(-1)! : null,
    );
  }

  prepare() {
    return this.store.transaction(() => {
      for (const source of ["presence", "timer", "workflow"] as const)
        this.scan(source);
      if (this.works) { this.scan("task"); this.scan("turn"); }
      const pending = this.store.rows<Pending>(
        "SELECT * FROM directory_outbox ORDER BY rev LIMIT ?",
        batch,
      );
      return pending.map(({ kind, id, rev, payload }): DirectoryChange => {
        if (kind === "presence")
          return {
            kind,
            id,
            rev,
            ...(JSON.parse(payload!) as Pick<
              Presence,
              "origin" | "person" | "at"
            >),
          };
        if (kind==="turn" || kind==="task")
          return {kind,id,rev,...workIndex(this.store,{kind,id})};
        const def = kind === "workflow" && definitions(this.store, id)[0];
        const origin =
          kind === "timer"
            ? timerRoom(this.store, id)
            : def
              ? workflowRoom(this.store, JSON.parse(def.value))
              : null;
        return { kind, id, rev, origin };
      });
    });
  }

  ack(changes: DirectoryChange[]) {
    this.store.transaction(() => {
      for (const change of changes) {
        if (
          change.kind !== "presence" &&
          this.store.rows(
            "SELECT 1 FROM directory_outbox WHERE rev=?",
            change.rev,
          ).length
        ) {
          if (change.origin)
            this.store.sql.exec(
              "INSERT OR IGNORE INTO directory_published VALUES(?,?)",
              change.kind,
              change.id,
            );
          else
            this.store.sql.exec(
              "DELETE FROM directory_published WHERE kind=? AND id=?",
              change.kind,
              change.id,
            );
        }
        this.store.sql.exec(
          "DELETE FROM directory_outbox WHERE rev=?",
          change.rev,
        );
      }
    });
    return !this.pending();
  }

  // Reserve the independent retry before the RPC, so the native alarm can rearm without waiting.
  async flush(
    send: (changes: DirectoryChange[], lag: number) => Promise<boolean>,
  ) {
    const now = Date.now();
    if (
      !this.pending() ||
      Number(this.store.meta("directory_retry_at") ?? 0) > now
    )
      return;
    this.store.setMeta("directory_retry_at", String(now + 30_000));
    try {
      const changes = this.prepare();
      if (await send(changes, this.lag())) {
        this.ack(changes);
        this.store.sql.exec("DELETE FROM meta WHERE key='directory_retry_at'");
      }
    } catch {
      /* The outbox and independent retry time survive a failed directory RPC. */
    }
  }

  nextWake(now: number) {
    return this.pending()
      ? Math.max(now + 1000, Number(this.store.meta("directory_retry_at") ?? 0))
      : null;
  }

  lag() {
    const oldest = this.store.rows<{ at: number | null }>(
      "SELECT min(at) AS at FROM directory_outbox",
    )[0].at;
    return oldest === null ? 0 : Math.max(0, Date.now() - oldest);
  }

  pending() {
    return (
      !!this.store.rows("SELECT 1 FROM directory_outbox LIMIT 1").length ||
      this.store.rows<{ n: number }>(
        "SELECT count(*) AS n FROM directory_scan WHERE position IS NULL",
      )[0].n < (this.works ? 5 : 3)
    );
  }
}
