import { workflowOntologyActive, type Env } from "../env";
import { evaluateRoutingFilters } from "../ontology/filters";
import { hex } from "../connectors/github-grant";
import { scopeName } from "../events";
import { operationKey } from "../connectors/github-authority-shadow";
import type { OperationRequest } from "../connectors/github-operation";
import { registry } from "../registry";
import type { BindingReceipt } from "../connectors/declarations";
import type { ReminderGrant, ToolContext } from "../connectors/types";
import { activeWorkflow, suspendActiveWorkflow, teamWorkflowDispatcher } from "./team-workflows";
import type { DispatchHost, WorkflowSignal } from "./workflow-dispatch";
import type { WorkSpec, WorkflowHost } from "./workflow-definition";
import { breakingPinnedTools, type BreakingToolChange } from "./workflow-tools";
import type { ChatSource } from "./workflow-chat-github";
import type { ChatDraft } from "./workflow-chat-view";
import { WorkflowEffectReceipts } from "./workflow-effect-receipts";
import type { BrainStore, Row } from "./store";
import { placeOf } from "./reminders";

type Job = {
  id: string;
  generation: number;
  source: string;
  config: string;
  started: number;
  cursor: number;
  poll: number | null;
  tick: number | null;
  drain: number | null;
};
type Host = {
  build(source: ChatSource, draft: ChatDraft): Promise<WorkflowHost>;
  enqueue(key: string, source: ChatSource, text: string): void;
  onConnectorBreaking?(
    id: string,
    generation: number,
    source: ChatSource,
    draft: ChatDraft,
    breaking: BreakingToolChange[],
  ): Promise<void>;
};
const heartbeat = 120_000;

export function nextWorkflowTick(expression: string, timeZone: string, after: number) {
  const [minute, hour, , , day] = expression.trim().split(/\s+/);
  const calendar = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const fits = (part: string, n: number) =>
    part === "*" || (part.startsWith("*/") ? n % Number(part.slice(2)) === 0 : Number(part) === n);
  let at = (Math.floor(after / 60_000) + 1) * 60_000;
  while (at - after < 9 * 86_400_000) {
    const fields = Object.fromEntries(calendar.formatToParts(at).map((p) => [p.type, p.value]));
    const d = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(fields.weekday);
    const m = Number(fields.minute),
      h = Number(fields.hour);
    const dayOK = day === "*" || (day === "1-5" ? d >= 1 && d <= 5 : Number(day) === d);
    if (dayOK && fits(hour, h) && fits(minute, m)) return at;
    at += (dayOK && fits(hour, h) ? 1 : Math.min(15, 60 - m)) * 60_000;
  }
  throw Error("No matching workflow tick");
}

export class WorkflowRuntime {
  readonly effects: WorkflowEffectReceipts;
  constructor(
    private env: Env,
    private storage: DurableObjectStorage,
    private store: BrainStore,
    private ports: Host,
  ) { this.effects = new WorkflowEffectReceipts(env,store); }

  private tables() {
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_jobs(id TEXT PRIMARY KEY,generation INTEGER NOT NULL,source TEXT NOT NULL,config TEXT NOT NULL,started INTEGER NOT NULL,cursor INTEGER NOT NULL DEFAULT 0,poll INTEGER,tick INTEGER,drain INTEGER)",
    );
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_output(key TEXT PRIMARY KEY,job TEXT NOT NULL,generation INTEGER NOT NULL)",
    );
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_filter_skips(id TEXT NOT NULL,generation INTEGER NOT NULL,seq INTEGER NOT NULL,reason TEXT NOT NULL,at INTEGER NOT NULL,PRIMARY KEY(id,generation,seq))",
    );
  }
  changed(id: string, receipt: BindingReceipt, source: ChatSource, draft: ChatDraft) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    this.tables();
    this.remove(id);
    if (receipt.state !== "active") return;
    const now = Date.now(),
      tick = draft.schedule ? nextWorkflowTick(draft.schedule, draft.timeZone!, now) : null;
    // Markdown and grants stay with the definition owner. Reconstruct them from the active revision.
    this.store.sql.exec(
      "INSERT INTO workflow_jobs(id,generation,source,config,started,poll,tick) VALUES(?,?,?,?,?,?,?)",
      id,
      receipt.generation,
      JSON.stringify(source),
      JSON.stringify({ ...draft, markdown: "" }),
      now,
      draft.events.length ? now : null,
      tick,
    );
  }
  remove(id: string) {
    if (!this.store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_jobs'").length) return;
    this.store.sql.exec("DELETE FROM workflow_jobs WHERE id=?", id);
    this.store.sql.exec("DELETE FROM workflow_output WHERE job=?", id);
  }
  nextWakeAt() {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return null;
    this.tables();
    return this.store.rows<{ at: number | null }>(
      "SELECT MIN(at) AS at FROM (SELECT MIN(poll) AS at FROM workflow_jobs UNION ALL SELECT MIN(tick) FROM workflow_jobs UNION ALL SELECT MIN(drain) FROM workflow_jobs)",
    )[0].at;
  }
  eventReady(repository: string) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return false;
    this.tables();
    return (
      this.store.sql.exec(
        "UPDATE workflow_jobs SET poll=? WHERE poll IS NOT NULL AND poll>? AND json_extract(config,'$.repository')=?",
        Date.now(),
        Date.now(),
        repository,
      ).rowsWritten > 0
    );
  }
  private live(job: Job) {
    return (
      this.store.rows("SELECT 1 FROM workflow_jobs WHERE id=? AND generation=?", job.id, job.generation).length > 0
    );
  }

  delivered(key: string) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    this.store.sql.exec(
      "UPDATE workflow_jobs SET drain=? WHERE (id,generation) IN (SELECT job,generation FROM workflow_output WHERE key=?)",
      Date.now(),
      key,
    );
  }

  async outputStands(key: string, target: string) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return false;
    this.tables();
    const job = this.store.rows<Job>(
      "SELECT j.* FROM workflow_jobs j JOIN workflow_output o ON j.id=o.job AND j.generation=o.generation WHERE o.key=?",
      key,
    )[0];
    if (!job) return false;
    const source: ChatSource = JSON.parse(job.source);
    if (placeOf(source.target) !== placeOf(target)) return false;
    const spec = activeWorkflow(this.storage, source.actor.tenant, job.id)?.spec;
    return !!spec && (await (await this.ports.build(source, JSON.parse(job.config))).stands(spec)) && this.live(job);
  }

  async due(now: number) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    this.tables();
    for (const job of this.store.rows<Job>(
      "SELECT * FROM workflow_jobs WHERE poll<=? OR tick<=? OR drain<=? ORDER BY min(coalesce(poll,1e16),coalesce(tick,1e16),coalesce(drain,1e16)) LIMIT 4",
      now,
      now,
      now,
    )) {
      await this.run(job, now);
    }
  }
  private async run(job: Job, now: number) {
    const source: ChatSource = JSON.parse(job.source),
      draft: ChatDraft = JSON.parse(job.config);
    const active = activeWorkflow(this.storage, source.actor.tenant, job.id);
    if (!active || active.generation !== job.generation) {
      this.store.sql.exec("DELETE FROM workflow_jobs WHERE id=? AND generation=?", job.id, job.generation);
      return;
    }
    const spec = active.spec,
      base = await this.ports.build(source, draft);
    const ontologyBacked = Boolean(draft.filters?.length || draft.playbook === "custom" || draft.ontologyLinkIds?.length);
    if (ontologyBacked && !workflowOntologyActive(this.env)) {
      await suspendActiveWorkflow(this.env, this.storage, source.actor.tenant, base, job.id, job.generation, "ontology_disabled");
      this.store.sql.exec("DELETE FROM workflow_jobs WHERE id=? AND generation=?", job.id, job.generation);
      return;
    }
    const breaking = breakingPinnedTools(base.catalog, spec);
    if (breaking.length > 0) {
      console.log(
        JSON.stringify({
          workflow_pins_stale: true,
          phase: "runtime",
          id: job.id,
          generation: job.generation,
          missing: breaking.map((c) => `${c.pin.connector}:${c.pin.key}:${c.reason}`),
        }),
      );
      await suspendActiveWorkflow(this.env, this.storage, source.actor.tenant, base, job.id, job.generation, "connector_updated");
      this.store.sql.exec("DELETE FROM workflow_jobs WHERE id=? AND generation=?", job.id, job.generation);
      await this.ports.onConnectorBreaking?.(job.id, job.generation, source, draft, breaking);
      return;
    }
    const grant = spec.grants[0],
      repoId = Number(grant.resource);
    const installation = JSON.parse(grant.basisRevision)[1];
    const update = (field: "tick" | "drain" | "poll" | "cursor", value: number | null) =>
      this.store.sql.exec(
        "UPDATE workflow_jobs SET " + field + "=? WHERE id=? AND generation=?",
        value,
        job.id,
        job.generation,
      );
    const delivery = async (key: string) => {
      const row = this.store.rows<Row>("SELECT status,receipt FROM outbox WHERE idem=?", key)[0];
      if (row?.status === "sent" && row.receipt)
        return { state: "delivered" as const, receipt: String(JSON.parse(row.receipt).subject) };
      return {
        state: row && ["dead", "void", "gone"].includes(row.status) ? ("refused" as const) : ("unknown" as const),
      };
    };
    let admitted: WorkflowSignal | undefined;
    // Within a single visible() check (spec -> member resource -> historical tool results -> immediate tool context),
    // avoid repeating identical single-repo inspectGithub roundtrips; reset on every fresh visible() entry or I/O step.
    let verifiedSpec = false;
    const freshStanding = async (s: WorkSpec, resource?: string): Promise<"holds" | "revoked" | "unknown"> => {
      if (base.standsState) return base.standsState(s, resource);
      return (await base.stands(s, resource)) ? "holds" : "revoked";
    };
    const host: DispatchHost = {
      ...base,
      standsState: async (s, resource) => {
        if (resource !== undefined && verifiedSpec && resource === grant.resource && this.live(job)) return "holds";
        verifiedSpec = false;
        const result = await freshStanding(s, resource);
        if (resource === undefined && result === "holds" && this.live(job)) verifiedSpec = true;
        return result;
      },
      stands: async (s, resource) => (await host.standsState!(s, resource)) === "holds",
      wake: async (_id, _generation, at) => {
        verifiedSpec = false;
        this.store.sql.exec(
          "UPDATE workflow_jobs SET drain=min(coalesce(drain,?),?) WHERE id=? AND generation=?",
          at,
          at,
          job.id,
          job.generation,
        );
      },
      signal: async (ref) => {
        verifiedSpec = false;
        return admitted?.evidence === ref ? admitted : undefined;
      },
      matches: (s, _index, fact) =>
        s.setter.tenant === source.scope.tenant && fact.resource === grant.resource && this.live(job),
      project: async (_spec, envelope) => {
        if (!this.live(job) || envelope.resource !== grant.resource) return;
        return { text: envelope.evidence, boundary: envelope.key };
      },
      workerCeiling: (s) =>
        s.revision.playbook === "ciFollowUp"
          ? { key: "ci:" + grant.resource, tokens: s.revision.limits.dailyTokens }
          : undefined,
      available: async (_s, pin) => this.live(job) && spec.plan.allowedTools.some((t) => t.key === pin.key),
      mayShowResult: async (s) => this.live(job) && (verifiedSpec || (await freshStanding(s)) === "holds"),
      context: async ({ args, call, pin, members }) => {
        const holds = verifiedSpec || (await freshStanding(spec)) === "holds";
        verifiedSpec = false;
        if (
          typeof args.repo !== "string" ||
          args.repo.toLowerCase() !== draft.repository ||
          !this.live(job) ||
          !holds
        )
          return;
        if (installation && grant.grant && ["github_comment","review.approve","review.request_changes","commit.signed","pull.merge"].includes(pin.key))
          this.effects.remember(call,{binding:job.id, resource:repoId, installation, tool:pin.key, owner:grant.grant, hops:Math.max(0,...members.map(m=>m.hops))});
        const context: ToolContext = {
          env: this.env,
          scope: source.scope,
          origin: source.origin,
          person: spec.setter.entry.subject,
          said: [],
          recent: [],
          sessionKey: source.session,
          callId: call,
          place: source.target,
          writesStand: () => this.live(job),
          proposeScope: (repo) => (repo === draft.repository ? undefined : "Outside the confirmed repository"),
        };
        const basis: ReminderGrant["basis"] =
          grant.kind === "anonymous"
            ? { kind: "anonymous" }
            : grant.kind === "installation"
              ? { kind: "chat-bound", under: grant.grant, installation: grant.account }
              : {
                  kind: "personal",
                  account: Number(grant.account),
                  generation: JSON.parse(grant.generation)[0],
                  mark: JSON.parse(grant.generation)[1],
                };
        if (["github_read", "github_api"].includes(pin.key))
          context.delegated = {
            names: [draft.repository],
            timer: job.id,
            stands: () => this.live(job),
            grants: [
              {
                repo: draft.repository,
                repo_id: repoId,
                setter: spec.setter.entry.subject,
                place: source.target,
                actions: ["read"],
                basis,
              },
            ],
          };
        return { context, grant };
      },
      deliver: async (_s, key, text) => {
        verifiedSpec = false;
        if (!this.live(job)) return { state: "refused" };
        this.store.transaction(() => {
          this.store.sql.exec("INSERT OR IGNORE INTO workflow_output VALUES(?,?,?)", key, job.id, job.generation);
          this.ports.enqueue(key, source, text);
        });
        return delivery(key);
      },
      readDelivery: async (_s, key) => {
        verifiedSpec = false;
        return delivery(key);
      },
      toolReceipt: async (_spec, pin, call) => {
        verifiedSpec = false;
        if (pin.key === "github_comment") return this.effects.comment(call);
        const id = "gh-op:" + (await hex(JSON.stringify([this.store.scopeName(), call])));
        const row = this.store.rows<{ proposal: string }>(
          "SELECT proposal FROM github_operation_origins WHERE id=?",
          id,
        )[0];
        if (!row || !this.live(job)) return;
        const request: OperationRequest = JSON.parse(row.proposal);
        if (
          request.repoId !== repoId ||
          request.repo !== draft.repository ||
          request.origin.call !== call ||
          request.origin.person !== spec.setter.entry.subject ||
          operationKey(request.op) !== pin.key ||
          !(await base.stands(spec))
        )
          return;
        const owner = this.env.BRAIN.getByName(
          scopeName({ tenant: source.scope.tenant, kind: "repo", id: draft.repository }),
        );
        const phase = await owner.githubOperationPhase(id);
        return phase === "unknown" ? undefined : { output: { state: phase, request: id } };
      },
    };
    const dispatcher = teamWorkflowDispatcher(this.env, this.storage, source.scope.tenant, host)!;
    if (job.poll !== null && job.poll <= now && installation) {
      const events = await registry(this.env).readWorkflowEvents(
        source.scope.tenant,
        repoId,
        installation,
        this.store.scopeName(),
        draft.events,
        job.started,
        job.cursor,
      );
      let deferredPoll: number | undefined;
      for (const { seq, fact, cause } of events) {
        if (!this.live(job)) return;
        if (
          fact.repository === draft.repository &&
          fact.repositoryId === repoId &&
          fact.installation === installation
        ) {
          if (workflowOntologyActive(this.env) && draft.filters?.length) {
            const evalRes = evaluateRoutingFilters(draft.filters, fact.routing);
            if (!evalRes.passed) {
              this.store.sql.exec(
                "INSERT OR IGNORE INTO workflow_filter_skips(id,generation,seq,reason,at) VALUES(?,?,?,?,?)",
                job.id,
                job.generation,
                seq,
                evalRes.failed ? `${evalRes.failed.field}:${evalRes.failed.op}` : "missing_routing",
                now,
              );
              update("cursor", seq);
              continue;
            }
          }
          const owners = workflowOntologyActive(this.env)
            ? (
                await registry(this.env).listOntologyLinks(source.actor.tenant, {
                  relation: "owns",
                  to: `github:repo/${draft.repository}`,
                  statuses: ["verified", "proposed"],
                })
              ).map((l) => ({
                path: l.scopeNote ?? "*",
                owner: l.from.replace(/^github:user\//, ""),
                status: l.status,
              }))
            : [];
          const evidence = JSON.stringify({
            repository: fact.repository,
            event: fact.event,
            trigger: fact.trigger,
            number: fact.number,
            ...(fact.head ? { headSha: fact.head } : {}),
            eventId: fact.key,
            at: fact.occurred,
            ...(owners.length ? { codeowners: owners } : {}),
          });
          admitted = {
            ...(cause && {cause}),
            resource: grant.resource,
            evidence,
            source: {
              kind: "event",
              logical: fact.key,
              matches: [
                {
                  connector: "github",
                  channel: "repository",
                  event: fact.event,
                  trigger: fact.trigger,
                  resource: grant.resource,
                },
              ],
            },
          };
          const received = await dispatcher.receive(job.id, job.generation, evidence);
          if (received === "connector_updated") {
            await this.ports.onConnectorBreaking?.(job.id, job.generation, source, draft, breakingPinnedTools(base.catalog, spec));
            return;
          }
          if (received === "unavailable") {
            deferredPoll = now + 30_000;
            break;
          }
        }
        update("cursor", seq);
      }
      update("poll", deferredPoll ?? (events.length === 32 ? now : now + heartbeat));
    }
    if (job.tick !== null && job.tick <= now && draft.schedule) {
      let deferredTick: number | undefined;
      const index = spec.bindings.findIndex((b) => b.source === "schedule");
      if (index >= 0) {
        const evidence = JSON.stringify({
          repository: draft.repository,
          scheduled: new Date(job.tick).toISOString(),
          timeZone: draft.timeZone,
        });
        admitted = {
          resource: grant.resource,
          evidence,
          source: { kind: "schedule", due: job.tick, index, pin: spec.bindings[index].definition },
        };
        const received = await dispatcher.receive(job.id, job.generation, evidence);
        if (received === "connector_updated") {
          await this.ports.onConnectorBreaking?.(job.id, job.generation, source, draft, breakingPinnedTools(base.catalog, spec));
          return;
        }
        if (received === "unavailable") deferredTick = now + 30_000;
      }
      update("tick", deferredTick ?? nextWorkflowTick(draft.schedule, draft.timeZone!, now));
    }
    let drain = job.drain;
    if (drain === null) {
      await dispatcher.rearm(job.id, job.generation);
      drain = this.store.rows<{ drain: number | null }>(
        "SELECT drain FROM workflow_jobs WHERE id=? AND generation=?",
        job.id,
        job.generation,
      )[0]?.drain ?? null;
    }
    if (drain !== null && drain <= now) {
      // Keep a crash recovery alarm until the queue owner has durably finished or parked this batch.
      update("drain", null);
      try {
        const outcome = await dispatcher.dispatch(job.id, job.generation);
        if (outcome === "connector_updated") {
          await this.ports.onConnectorBreaking?.(job.id, job.generation, source, draft, breakingPinnedTools(base.catalog, spec));
        }
      } catch (error) {
        if (this.live(job)) update("drain", now + 30_000);
        throw error;
      }
    }
  }
}
