/** A verified GitHub fact. Object identities and a logical revision are sufficient
 * to wake a workflow; titles, bodies, authors and credentials stay at the provider. */
export type WorkflowFact = {
  key: string;
  repository: string;
  repositoryId: number;
  installation: string;
  trigger: string;
  event: string;
  occurred: number;
  number?: number;
  head?: string;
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
      "CREATE TABLE IF NOT EXISTS workflow_event_listeners(tenant TEXT NOT NULL,resource INTEGER NOT NULL,brain TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(tenant,resource,brain))",
    );
  }
  record(tenant: string, fact: WorkflowFact, now: number) {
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
      }>("SELECT brain FROM workflow_event_listeners WHERE tenant=? AND resource=?", tenant, fact.repositoryId)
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
      .exec<{ seq: number; fact: string }>(
        "SELECT seq,fact FROM workflow_events WHERE tenant=? AND resource=? AND installation=? AND trigger IN (SELECT value FROM json_each(?)) AND received>=? AND occurred>=? AND seq>? ORDER BY seq LIMIT 32",
        tenant,
        resource,
        installation,
        JSON.stringify(keys),
        since,
        Math.floor(since / 1000) * 1000,
        after,
      )
      .toArray()
      .map((r) => ({ seq: r.seq, fact: JSON.parse(r.fact) as WorkflowFact }));
  }
}
