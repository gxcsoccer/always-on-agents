import type { Item } from "../model/openai";
import type { WorkLimits } from "./workflow-definition";

export type Envelope = {
  key: string;
  source: "event" | "schedule";
  resource: string;
  evidence: string;
  matches: number[];
  hops: number;
};
export type DeliveryReceipt = { state: "delivered"; receipt: string } | { state: "unknown" | "refused" };
export type Batch = {
  id: string;
  generation: number;
  state: string;
  until_at: number;
  items: string;
  steps: number;
  audience: string | null;
  delivery: string | null;
  boundary: string | null;
};
const schema = [
  "CREATE TABLE IF NOT EXISTS workflow_batches (id TEXT PRIMARY KEY, tenant TEXT, binding TEXT, generation INTEGER, due INTEGER, state TEXT, lease TEXT, until_at INTEGER DEFAULT 0, items TEXT DEFAULT '[]', steps INTEGER DEFAULT 0, audience TEXT, delivery TEXT, boundary TEXT)",
  "CREATE INDEX IF NOT EXISTS workflow_batch_binding ON workflow_batches(tenant,binding,generation,state)",
  "CREATE TABLE IF NOT EXISTS workflow_envelopes (seq INTEGER PRIMARY KEY, tenant TEXT, binding TEXT, source_key TEXT, batch TEXT, value TEXT, UNIQUE(tenant,binding,source_key))",
  "CREATE INDEX IF NOT EXISTS workflow_members ON workflow_envelopes(batch,seq)",
  "CREATE TABLE IF NOT EXISTS workflow_marks (tenant TEXT,binding TEXT,kind TEXT,key TEXT,value TEXT NOT NULL, PRIMARY KEY(tenant,binding,kind,key))",
];

// Deletion can also run on a storage object which has only ever used the definition owner.
export function retireWorkflowDispatch(db: SqlStorage, tenant: string, binding: string) {
  if (!db.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_batches'").toArray().length)
    return;
  db.exec("DELETE FROM workflow_envelopes WHERE tenant=? AND binding=?", tenant, binding);
  db.exec("DELETE FROM workflow_batches WHERE tenant=? AND binding=?", tenant, binding);
  db.exec(
    "DELETE FROM workflow_marks WHERE tenant=? AND binding=? AND kind NOT IN ('delivery','repair','effect','call','hold','usage')",
    tenant,
    binding,
  );
}

export class WorkflowQueue {
  constructor(
    readonly storage: DurableObjectStorage,
    readonly tenant: string,
    readonly binding: string,
    readonly turns?: import("./turn-runs").TurnRuns,
  ) {
    for (const statement of schema) storage.sql.exec(statement);
  }
  get db() {
    return this.storage.sql;
  }
  mark<T>(kind: string, key: string): T | undefined {
    const row = this.db
      .exec<{
        value: string;
      }>(
        "SELECT value FROM workflow_marks WHERE tenant=? AND binding=? AND kind=? AND key=?",
        this.tenant,
        this.binding,
        kind,
        key,
      )
      .toArray()[0];
    return row && JSON.parse(row.value);
  }
  save(kind: string, key: string, value: unknown) {
    this.db.exec(
      "INSERT OR REPLACE INTO workflow_marks VALUES(?,?,?,?,?)",
      this.tenant,
      this.binding,
      kind,
      key,
      JSON.stringify(value),
    );
  }
  enqueue(generation: number, envelope: Envelope, limits: WorkLimits, now: number, actor?: import("../connectors/declarations").Entry) {
    return this.storage.transactionSync(() => {
      const fields = [this.tenant, this.binding] as const;
      if (
        this.db
          .exec(
            "SELECT 1 FROM workflow_envelopes WHERE tenant=? AND binding=? AND source_key=?",
            ...fields,
            envelope.key,
          )
          .toArray().length
      )
        return "duplicate";
      const pending = this.db
        .exec<{
          n: number;
        }>(
          "SELECT COUNT(*) AS n FROM workflow_envelopes e JOIN workflow_batches b ON b.id=e.batch WHERE b.tenant=? AND b.binding=? AND b.generation=? AND b.state!='done'",
          ...fields,
          generation,
        )
        .one().n;
      if (pending >= limits.queue) {
        const key = String(generation);
        this.save("gap", key, { since: this.mark<{ since: number }>("gap", key)?.since ?? now, last: now });
        return "gap";
      }
      this.db.exec(
        "UPDATE workflow_batches SET state='sealed' WHERE tenant=? AND binding=? AND generation=? AND state='open' AND due<=?",
        ...fields,
        generation,
        now,
      );
      let batch = this.db
        .exec<{
          id: string;
        }>(
          "SELECT id FROM workflow_batches WHERE tenant=? AND binding=? AND generation=? AND state='open'",
          ...fields,
          generation,
        )
        .toArray()[0]?.id;
      if (!batch) {
        batch = crypto.randomUUID();
        this.db.exec(
          "INSERT INTO workflow_batches(id,tenant,binding,generation,due,state) VALUES(?,?,?,?,?,'open')",
          batch,
          ...fields,
          generation,
          now + limits.windowMs,
        );
      }
      this.db.exec(
        "INSERT INTO workflow_envelopes(tenant,binding,source_key,batch,value) VALUES(?,?,?,?,?)",
        ...fields,
        envelope.key,
        batch,
        JSON.stringify(envelope),
      );
      if (this.turns && actor) {
        const owner = {kind:"workflow",entry:actor} as const;
        const member = this.turns.admit("workflow_input",JSON.stringify([this.binding,envelope.key]),owner,now);
        const parent = this.turns.from("workflow",batch);
        if (parent) this.turns.merge(member,parent);
        else this.turns.link("workflow",batch,member);
      }
      if (
        this.db.exec<{ n: number }>("SELECT count(*) AS n FROM workflow_envelopes WHERE batch=?", batch).one().n >=
        limits.batch
      )
        this.db.exec("UPDATE workflow_batches SET state='sealed',due=? WHERE id=?", now, batch);
      return "accepted";
    });
  }
  nextWakeAt(generation: number, now: number): number | undefined {
    const row = this.db
      .exec<{
        state: string;
        due: number;
        until_at: number;
      }>("SELECT state,due,until_at FROM workflow_batches WHERE tenant=? AND binding=? AND generation=? AND state!='done' ORDER BY rowid LIMIT 1", this.tenant, this.binding, generation)
      .toArray()[0];
    if (!row) return;
    const busy = this.db
      .exec<{
        end: number | null;
      }>("SELECT MAX(until_at) AS end FROM workflow_batches WHERE tenant=? AND binding=? AND state='running'", this.tenant, this.binding)
      .one().end;
    return Math.max(now, busy ?? 0, row.state === "running" ? row.until_at : row.due);
  }
  claim(generation: number, now: number) {
    return this.storage.transactionSync(() => {
      if (
        this.db
          .exec(
            "SELECT 1 FROM workflow_batches WHERE tenant=? AND binding=? AND generation<>? AND state='running' AND until_at>? LIMIT 1",
            this.tenant,
            this.binding,
            generation,
            now,
          )
          .toArray().length
      )
        return;
      // The oldest batch owns the logical turn even while its budget is parked or an earlier invocation is running.
      const row = this.db
        .exec<
          Batch & { due: number }
        >("SELECT * FROM workflow_batches WHERE tenant=? AND binding=? AND generation=? AND state!='done' ORDER BY rowid LIMIT 1", this.tenant, this.binding, generation)
        .toArray()[0];
      if (!row || row.until_at > now || (row.state === "open" && row.due > now)) return;
      const lease = crypto.randomUUID();
      if (!this.mark("turn", row.id)) {
        this.save("turn", row.id, { at: now });
        if (!row.steps && !row.delivery && !row.audience) this.save("turnTokens",row.id,0);
      }
      this.db.exec(
        "UPDATE workflow_batches SET lease=?, until_at=?,state='running' WHERE id=?",
        lease,
        now + 180_000,
        row.id,
      );
      return { id: row.id, lease };
    });
  }
  held(id: string, lease: string) {
    return this.db
      .exec<Batch>(
        "SELECT * FROM workflow_batches WHERE id=? AND tenant=? AND binding=? AND lease=? AND state='running'",
        id,
        this.tenant,
        this.binding,
        lease,
      )
      .toArray()[0];
  }
  members(id: string): Envelope[] {
    return this.db
      .exec<{ value: string }>("SELECT value FROM workflow_envelopes WHERE batch=? ORDER BY seq", id)
      .toArray()
      .map((row) => JSON.parse(row.value));
  }
  append(id: string, lease: string, items: Item[], steps: number) {
    const row = this.held(id, lease);
    if (row)
      this.db.exec(
        "UPDATE workflow_batches SET items=?,steps=steps+?,until_at=? WHERE id=?",
        JSON.stringify([...JSON.parse(row.items), ...items]),
        steps,
        Date.now() + 180_000,
        id,
      );
  }
  release(id: string, lease: string, state: "done" | "parked" | "sealed") {
    if (!this.held(id, lease)) return;
    if (state === "parked") this.save("parkedAt",id,Date.now());
    this.db.exec(
      "UPDATE workflow_batches SET state=?,lease=NULL,until_at=0,due=?,items=CASE WHEN ?='done' THEN '[]' ELSE items END WHERE id=?",
      state,
      state === "parked"
        ? Math.min(Date.now() + 600_000, (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000)
        : Date.now() + 30_000,
      state,
      id,
    );
  }
}
