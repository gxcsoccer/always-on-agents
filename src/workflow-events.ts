/** A verified GitHub fact. Object identities and a logical revision are sufficient
 * to wake a workflow; titles, bodies, authors and credentials stay at the provider. */
import type { RoutingFact } from "./ontology/types";

export type WorkflowCause = { origin: string; receipt: string; hops: number; exactEcho: boolean };
export type WorkflowEffect = Pick<WorkflowCause, "origin" | "receipt" | "hops">;
export type WorkflowFact = {
  key: string;
  repository: string;
  repositoryId: number;
  installation: string;
  trigger: string;
  event: string;
  occurred: number;
  providerRef?: string;
  number?: number;
  head?: string;
  /** Strictly non-PII structural routing attributes populated only when WORKFLOW_ONTOLOGY is enabled. */
  routing?: RoutingFact;
};

export class WorkflowEvents {
  constructor(private sql: SqlStorage) {
    sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, tenant TEXT NOT NULL, resource INTEGER NOT NULL, installation TEXT NOT NULL, trigger TEXT NOT NULL, logical TEXT NOT NULL, received INTEGER NOT NULL, occurred INTEGER NOT NULL, fact TEXT NOT NULL, UNIQUE(tenant,resource,trigger,logical))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS workflow_events_resource ON workflow_events(tenant,resource,installation,seq)",
    );
    sql.exec("CREATE INDEX IF NOT EXISTS workflow_events_age ON workflow_events(received)");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_provider_effects(tenant TEXT,resource INTEGER,installation TEXT,provider_ref TEXT,origin TEXT,receipt TEXT,hops INTEGER,at INTEGER,PRIMARY KEY(tenant,resource,installation,provider_ref))",
    );
    sql.exec(
      "CREATE INDEX IF NOT EXISTS workflow_provider_effects_age ON workflow_provider_effects(at)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_event_listeners(tenant TEXT NOT NULL,resource INTEGER NOT NULL,brain TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(tenant,resource,brain))",
    );
  }
  effect(
    tenant: string,
    resource: number,
    installation: string,
    providerRef: string,
    cause: WorkflowEffect,
    now: number,
  ) {
    this.sql.exec(
      "INSERT OR IGNORE INTO workflow_provider_effects VALUES(?,?,?,?,?,?,?,?)",
      tenant,
      resource,
      installation,
      providerRef,
      cause.origin,
      cause.receipt,
      cause.hops,
      now,
    );
  }
  record(tenant: string, fact: WorkflowFact, now: number) {
    this.sql.exec("DELETE FROM workflow_provider_effects WHERE at<?", now - 7 * 86_400_000);
    this.sql.exec("DELETE FROM workflow_events WHERE received<?", now - 7 * 86_400_000);
    this.sql.exec("DELETE FROM workflow_event_listeners WHERE expires<=?", now);
    this.sql.exec(
      "INSERT OR IGNORE INTO workflow_events(tenant,resource,installation,trigger,logical,received,occurred,fact) VALUES(?,?,?,?,?,?,?,?)",
      tenant,
      fact.repositoryId,
      fact.installation,
      fact.trigger,
      fact.key,
      now,
      fact.occurred,
      JSON.stringify(fact),
    );
    return this.sql
      .exec<{
        brain: string;
      }>(
        "SELECT brain FROM workflow_event_listeners WHERE tenant=? AND resource=?",
        tenant,
        fact.repositoryId,
      )
      .toArray();
  }
  read(
    tenant: string,
    resource: number,
    installation: string,
    brain: string,
    keys: string[],
    since: number,
    after: number,
  ) {
    this.sql.exec(
      "INSERT OR REPLACE INTO workflow_event_listeners VALUES(?,?,?,?)",
      tenant,
      resource,
      brain,
      Date.now() + 300_000,
    );
    return this.sql
      .exec<{
        seq: number;
        fact: string;
        origin: string | null;
        receipt: string | null;
        hops: number | null;
      }>(
        `SELECT e.seq,e.fact,w.origin,w.receipt,w.hops FROM workflow_events e LEFT JOIN workflow_provider_effects w
          ON w.tenant=e.tenant AND w.resource=e.resource AND w.installation=e.installation
          AND w.provider_ref=json_extract(e.fact,'$.providerRef') WHERE e.tenant=? AND e.resource=? AND e.installation=?
          AND e.trigger IN (SELECT value FROM json_each(?)) AND e.received>=? AND e.occurred>=? AND e.seq>? ORDER BY e.seq LIMIT 32`,
        tenant,
        resource,
        installation,
        JSON.stringify(keys),
        since,
        Math.floor(since / 1000) * 1000,
        after,
      )
      .toArray()
      .map((r) => {
        const fact = JSON.parse(r.fact) as WorkflowFact;
        const cause =
          r.origin && r.receipt && r.hops !== null
            ? {
                origin: r.origin,
                receipt: r.receipt,
                hops: r.hops,
                exactEcho: !fact.providerRef?.startsWith("commit:"),
              }
            : undefined;
        return { seq: r.seq, fact, ...(cause && { cause }) };
      });
  }
}
