import type { Target } from "../events";
import { ownedBy } from "../person-identity";
import { timerRoom, workflowRoom } from "./channel-directory";
import { placeOf } from "./reminders";
import type { BindingKey } from "./directory-bindings";
import type { BrainStore } from "./store";
import { has, type Confirmed } from "./workflow-records";

type Kept = { id: number; native: string; target: string };
type WorkflowPost = Kept & { generation: number; definition: string; source: string };

/** A binding alone does not prove where an individual report went. Match the native
 * generation and receipt. Only source reads still disclosable to this audience may contribute text. */
export type ReportEvidence = { binding: BindingKey; repositories: number[]; version: string };
export function groupReportCandidates(
  s: BrainStore,
  realm: string,
  connector: string,
  app: string,
  since: number,
  ceiling: number,
): Map<number, ReportEvidence[]> {
  const accepted = new Map<number, ReportEvidence[]>();
  function admit(outbox: number, evidence: ReportEvidence) {
    const sources = accepted.get(outbox) ?? [];
    sources.push(evidence);
    accepted.set(outbox, sources);
  }
  const bounds = `k.side='out' AND k.seq<=?1 AND k.at>=?2 AND o.created_at>=?2
    AND o.status='sent' AND o.text!='' AND json_type(o.receipt,'$.subject')='text'
    AND json_extract(o.target,'$.connector')=?3 AND json_extract(o.target,'$.address.app_id')=?4
    AND json_extract(o.target,'$.address.chat_id')=?5 AND json_type(o.target,'$.address.visible_to') IS NULL
    AND json_type(o.target,'$.address.open_id') IS NULL AND o.ask IS NULL AND o.review IS NULL AND o.interaction IS NULL
    AND o.private=0 AND o.guard IS NULL AND (o.reads IS NULL OR o.reads='[]')
    AND NOT EXISTS(SELECT 1 FROM revisions r WHERE r.subject=json_extract(o.receipt,'$.subject') AND r.deleted=1)`;
  const args = [ceiling, since, connector, app, s.scope().id];
  const timers = () =>
    s.rows<Kept & { bound: string }>(
      `SELECT DISTINCT o.id,o.target,t.target AS bound,json_extract(i.principal,'$.id') AS native
    FROM outbox o JOIN group_message_order k ON k.source=o.id
    JOIN group_answers a ON a.outbox_id=o.id AND a.restricted=0 AND a.receipt_subject=json_extract(o.receipt,'$.subject')
    JOIN inbox i ON i.run_id=o.run_id AND i.source='timer' AND i.kind='timer'
    JOIN timer_where t ON t.timer_id=json_extract(i.principal,'$.id') AND t.before=0
    JOIN timers timer ON timer.id=t.timer_id AND timer.session_key=i.session_key
    WHERE ${bounds} AND NOT EXISTS(SELECT 1 FROM inbox other WHERE other.run_id=o.run_id AND other.id<>i.id)
    AND json_extract(t.target,'$.address.app_id')=?4 AND json_extract(t.target,'$.address.chat_id')=?5`,
      ...args,
    );
  const admitTimers = () =>
    timers()
      .filter((row) => {
        const origin = timerRoom(s, row.native);
        return (
          origin &&
          "realm" in origin &&
          origin.realm === realm &&
          placeOf(row.bound) &&
          placeOf(row.bound) === placeOf(row.target)
        );
      })
      .forEach((row) => admit(row.id, { binding: { kind: "timer", id: row.native }, repositories: [], version: JSON.stringify(row) }));
  if (!(has(s, "workflow_output") && has(s, "workflow_jobs") && has(s, "team_workflows"))) {
    admitTimers();
    return accepted;
  }
  const posts = () =>
    s.rows<WorkflowPost>(
      `SELECT o.id,o.target,w.job AS native,w.generation,d.value AS definition,j.source
    FROM outbox o JOIN group_message_order k ON k.source=o.id
    JOIN workflow_output w ON w.key=o.idem JOIN workflow_jobs j ON j.id=w.job AND j.generation=w.generation
    JOIN team_workflows d ON d.id=w.job AND d.tenant=?6 AND d.kind='definition'
    WHERE ${bounds} AND coalesce(json_extract(d.value,'$.deleted'),0)=0
    AND json_extract(d.value,'$.active.generation')=w.generation`,
      ...args,
      s.scope().tenant,
    );
  admitTimers();
  for (const post of posts()) {
    const def = JSON.parse(post.definition) as Confirmed,
      source = JSON.parse(post.source) as {
        target?: string;
        origin?: { app_id?: string; tenant_key?: string };
        scope?: { tenant?: string; id?: string; kind?: string };
      };
    const origin = workflowRoom(s, def);
    if (
      !origin ||
      !("realm" in origin) ||
      origin.realm !== realm ||
      source.scope?.kind !== "chat" ||
      source.scope.id !== s.scope().id ||
      source.scope.tenant !== s.scope().tenant ||
      JSON.stringify([source.origin?.app_id, source.origin?.tenant_key]) !== realm ||
      !source.target ||
      !placeOf(source.target) ||
      placeOf(source.target) !== placeOf(post.target)
    )
      continue;
    const target = JSON.parse(source.target) as Target;
    if (target.address.visible_to || target.address.open_id) continue;
    const grants = def.active.spec.grants;
    if (
      !grants.length ||
      grants.some(
        (grant) =>
          grant.kind !== "anonymous" ||
          grant.connector !== "github" ||
          !ownedBy({ entry: def.active.spec.setter.entry }, grant.entry) ||
          grant.place !== def.active.spec.setter.place,
      )
    )
      continue;
    admit(post.id, {
      binding: { kind: "workflow", id: post.native },
      repositories: [...new Set(grants.map(grant => Number(grant.resource)))],
      version: JSON.stringify(post),
    });
  }
  return accepted;
}
