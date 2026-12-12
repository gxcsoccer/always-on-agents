import type { Env } from "../env";
import { registry } from "../registry";
import type { BrainStore, InboxRow } from "./store";
import { restoreWorkflowBinding } from "./team-workflows";
import { placeOf } from "./reminders";
import { breakingPinnedTools } from "./workflow-tools";
import { sameValue, type WorkSpec, type WorkflowHost } from "./workflow-definition";
import { definitions, has, type Confirmed } from "./workflow-records";
import { restoredGrant, type AccountGrant } from "./workflow-grant-impact";
import {
  grantNotice,
  type GrantChange,
  type GrantContext,
  type RecoveryIssue,
} from "./workflow-grant-notices";
import type { ChatSource } from "./workflow-chat-github";

type Ports = {
  context(id: string, def: Confirmed): GrantContext | undefined;
  host(context: GrantContext): Promise<WorkflowHost>;
  send(idem: string, source: ChatSource, text: string): void;
  readReply(question: string, words: string): Promise<"allow" | "deny" | undefined>;
  current(event: InboxRow): boolean;
  verify(event: InboxRow): Promise<boolean>;
  shown(event: InboxRow, subject: string, text: string): Promise<boolean>;
};
type Prompt = {
  id: string;
  generation: number;
  current: AccountGrant;
  signature: string;
  idem: string;
  expires: number;
  after: number;
  declined?: boolean;
};
type Approval = { prompt: Prompt; valid: () => boolean };
const promptKey = (id: string) => "workflow-grant-prompt:" + id;

export class WorkflowGrantRecovery {
  constructor(
    private env: Env,
    private storage: DurableObjectStorage,
    private store: BrainStore,
    private ports: Ports,
  ) {}

  paused(id: string, generation: number, def: Confirmed) {
    const context = this.ports.context(id, def);
    if (context) this.store.setMeta("workflow-chat-context:" + id, JSON.stringify(context));
    else this.store.setMeta("workflow-missing-notice:" + id, String(generation));
    grantNotice(
      this.store,
      id,
      generation,
      "paused",
      "",
      def.active.spec.setter.entry,
      context,
      this.ports.send,
    );
  }

  async installed(tenant: string, current: AccountGrant) {
    if (tenant !== this.store.scope().tenant || !has(this.store, "team_workflows")) return;
    const rows = this.store.rows<{ id: string }>(
      "SELECT id FROM team_workflows WHERE tenant=? AND kind='definition' AND json_extract(value,'$.pauseAuthorization') IS NOT NULL",
      tenant,
    );
    for (const { id } of rows) await this.recover(id, current);
    return this.store.rows(
      `SELECT 1 FROM team_workflows, json_each(team_workflows.value,'$.active.spec.grants') g
       WHERE tenant=? AND kind='definition' AND json_extract(team_workflows.value,'$.active.state')='paused'
       AND json_extract(team_workflows.value,'$.pauseReason')='grant_revoked'
       AND json_extract(team_workflows.value,'$.pauseAuthorization.previousPause') IS NULL
       AND json_extract(g.value,'$.grant')=? LIMIT 1`, tenant, current.owner,
    ).length > 0;
  }

  private async budget(id: string, spec: WorkSpec) {
    const tenant = await registry(this.env).recordUsage(spec.setter.tenant, 0);
    const scope = Number(this.store.meta("tokens:" + tenant.day) ?? 0);
    const used = has(this.store, "workflow_marks")
      ? Number(
          this.store.rows<{ value: string }>(
            "SELECT value FROM workflow_marks WHERE tenant=? AND binding=? AND kind='usage' AND key=?",
            spec.setter.tenant,
            id,
            tenant.day,
          )[0]?.value ?? 0,
        )
      : 0;
    const limit = spec.revision.limits.dailyTokens;
    const worker =
      spec.revision.playbook === "ciFollowUp"
        ? Number(
            this.store.meta(
              "workflow_worker:" + JSON.stringify(["ci:" + spec.grants[0].resource, tenant.day]),
            ) ?? 0,
          )
        : 0;
    return (
      tenant.allowed && scope < tenant.limits.scope_daily_tokens && used < limit && worker < limit
    );
  }

  private async recover(id: string, current: AccountGrant, approval?: Approval) {
    const read = () => {
      const row = definitions(this.store, id)[0];
      return row && (JSON.parse(row.value) as Confirmed | undefined);
    };
    const def = read();
    if (
      def?.active.state !== "paused" ||
      def.pauseReason !== "grant_revoked" ||
      !def.pauseAuthorization ||
      def.pauseAuthorization.previousPause
    )
      return;
    const active = def.active,
      previous = active.spec,
      grant = previous.grants[0];
    // This connector confirms a single personal grant; never broaden a composite or public binding.
    if (
      previous.grants.length !== 1 ||
      grant.connector !== "github" ||
      grant.kind !== "personalOAuth" ||
      !sameValue(def.pauseAuthorization.entry, grant.entry)
    )
      return;
    const match = restoredGrant(
      { owner: grant.grant, account: grant.account, generation: JSON.parse(grant.generation)[0] },
      current,
    );
    if (!match) return;
    const context = this.ports.context(id, def);
    if (!context || !sameValue(context.source.actor, previous.setter) ||
        context.source.actor.place !== previous.plan.destination.place) {
      this.store.setMeta("workflow-missing-notice:" + id, String(active.generation));
      return;
    }
    const live = () => {
      const row = read();
      return (
        current.generation > Number(this.store.meta("workflow-revoked-generation:" + current.owner) ?? -1) &&
        row?.active.state === "paused" &&
        row.active.generation === active.generation &&
        row.pauseReason === "grant_revoked" &&
        sameValue(row.pauseAuthorization, def.pauseAuthorization) &&
        (!approval || approval.valid())
      );
    };
    const attempt = JSON.stringify([current.generation, current.account, current.mark]);
    const notice = (change: GrantChange) =>
      grantNotice(
        this.store,
        id,
        active.generation,
        change,
        change === "confirm" ? attempt : "",
        grant.entry,
        context,
        this.ports.send,
        change === "resumed" ? approval?.prompt.idem : undefined,
      );
    const blocked = (change: RecoveryIssue) => {
      if (live()) this.store.transaction(() => notice(change));
      return false;
    };
    if (match === "changed" && !approval) {
      this.store.transaction(() => {
        const idem = notice("confirm");
        const saved = this.store.meta(promptKey(id));
        if (saved && (JSON.parse(saved) as Prompt).idem === idem) return;
        this.store.setMeta(
          promptKey(id),
          JSON.stringify({
            id,
            generation: active.generation,
            current,
            signature: JSON.stringify([current.generation, current.mark ?? null]),
            idem,
            expires: Date.now() + previous.revision.limits.previewMs,
            after: this.store.rows<{ id: number }>(
              "SELECT coalesce(max(id),0) AS id FROM inbox WHERE session_key=?",
              context.source.session,
            )[0].id,
          } satisfies Prompt),
        );
      });
      return;
    }
    const host = await this.ports.host(context);
    if (!(await host.access(previous.setter, previous.revision.scope, "edit")))
      return blocked("membership");
    if (def.preview || !sameValue(def.candidate, previous.revision.pin)) return blocked("revision");
    const resolveCompatPin = <T extends WorkSpec["plan"]["allowedTools"][number]>(
      kind: "tool" | "trigger" | "channel",
      pin: T,
    ): T | undefined => {
      const live = host.catalog.bundles.find(
        (bundle) =>
          bundle.bundle.connector === pin.connector &&
          bundle.bundle.declarations.some(
            (decl) =>
              decl.kind === kind &&
              decl.key === pin.key &&
              decl.revision === pin.revision &&
              (kind !== "channel" ||
                (decl.kind === "channel" &&
                  decl.delivery !== "none" &&
                  "kind" in pin &&
                  decl.places.includes((pin as WorkSpec["plan"]["destination"]["channel"]).kind))),
          ),
      );
      return live ? { ...pin, digest: live.digest } : undefined;
    };
    const refreshedTools = previous.plan.allowedTools.map((pin) => resolveCompatPin("tool", pin));
    const refreshedTriggers = previous.plan.triggers.map((trigger) => {
      const definition = resolveCompatPin("trigger", trigger.definition);
      return definition ? { ...trigger, definition } : undefined;
    });
    const refreshedChannel = resolveCompatPin("channel", previous.plan.destination.channel);
    if (
      breakingPinnedTools(host.catalog, previous).length > 0 ||
      refreshedTools.some((pin) => !pin) ||
      refreshedTriggers.some((trigger) => !trigger) ||
      !refreshedChannel
    )
      return blocked("revision");
    const refreshedPlan: WorkSpec["plan"] = {
      ...previous.plan,
      allowedTools: refreshedTools as WorkSpec["plan"]["allowedTools"],
      triggers: refreshedTriggers as WorkSpec["plan"]["triggers"],
      destination: { ...previous.plan.destination, channel: refreshedChannel },
    };
    const evidence = await host.evidence(previous.setter, previous.revision, refreshedPlan);
    const fresh = evidence?.grants[0];
    if (!evidence || !fresh || fresh.kind !== "personalOAuth" || evidence.grants.length !== 1)
      return blocked("repository");
    if (
      fresh.account !== current.account ||
      JSON.parse(fresh.generation)[0] !== current.generation ||
      (current.mark && JSON.parse(fresh.generation)[1] !== current.mark)
    )
      return;
    if (!sameValue({ ...grant, account: fresh.account, generation: fresh.generation }, fresh))
      return blocked("repository");
    const spec: WorkSpec = {
      revision: previous.revision,
      plan: refreshedPlan,
      setter: previous.setter,
      effects: previous.effects,
      grants: [fresh],
      estimate: evidence.estimate,
      expectedGeneration: active.generation,
      expiresAt: Date.now() + previous.revision.limits.previewMs,
    };
    if (!(await this.budget(id, spec))) return blocked("budget");
    if (!live()) return;
    if (match === "changed" && approval?.prompt.signature !== fresh.generation) return;
    const done = await restoreWorkflowBinding(
      this.storage,
      previous.setter.tenant,
      host,
      active,
      spec,
      live,
      () => {
        notice("resumed");
        this.store.sql.exec("DELETE FROM meta WHERE key=?", promptKey(id));
      },
    );
    if (!done && live()) {
      const latest = read();
      return blocked(
        latest?.preview || !sameValue(latest?.candidate, previous.revision.pin)
          ? "revision"
          : "repository",
      );
    }
    return done;
  }

  delivered(idem: string) {
    const key = idem.slice("workflow-grant:".length);
    const [, , change] = JSON.parse(key);
    if (change === "confirm") {
      const turns = this.store.turns;
      turns?.decide(
        turns.from("workflow_lifecycle", key),
        "waiting_confirmation",
        "account_changed",
      );
    }
  }

  deliverable(idem: string) {
    const [id, generation, kind] = JSON.parse(idem.slice("workflow-grant:".length));
    if (kind !== "confirm") return true;
    const raw = this.store.meta(promptKey(id));
    if (!raw) return false;
    const prompt: Prompt = JSON.parse(raw);
    const row = definitions(this.store, id)[0];
    const def: Confirmed | undefined = row && JSON.parse(row.value);
    return (
      !prompt.declined &&
      prompt.idem === idem &&
      prompt.expires > Date.now() &&
      def?.active.state === "paused" &&
      def.active.generation === generation
    );
  }

  async answer(event: InboxRow, source: ChatSource) {
    if (!event.text || !event.reply_to) return;
    const data = JSON.parse(event.data ?? "{}");
    if (data.replies_to && !data.replied_directly) return;
    type Offered = {
      idem: string;
      target: string;
      text: string;
      sent_at: number;
      subject: string;
      prompt: string;
    };
    const candidates = this.store
      .rows<Offered>(
        `SELECT o.idem,o.target,o.text,o.sent_at,json_extract(o.receipt,'$.subject') AS subject,m.value AS prompt
      FROM meta m JOIN outbox o ON o.idem=json_extract(m.value,'$.idem') WHERE m.key GLOB 'workflow-grant-prompt:*'
      AND o.status='sent' AND json_extract(m.value,'$.expires')>? AND (? IS NULL OR json_extract(o.receipt,'$.subject')=?)`,
        Date.now(),
        data.replies_to ?? null,
        data.replies_to ?? null,
      )
      .filter(
        (row) =>
          placeOf(row.target) === placeOf(event.reply_to) &&
          row.subject &&
          data.written_at >= row.sent_at &&
          this.deliverable(row.idem),
      );
    if (candidates.length !== 1) return;
    const message = candidates[0],
      prompt: Prompt = JSON.parse(message.prompt);
    if (!data.replies_to) {
      // An unthreaded approval has to be adjacent and unambiguous, just like a workflow preview.
      if (
        this.store.rows(
          "SELECT 1 FROM workflow_chat_previews WHERE place=? AND closed=0 AND expires>? LIMIT 1",
          source.actor.place,
          Date.now(),
        ).length ||
        this.store.rows(
          "SELECT 1 FROM inbox WHERE session_key=? AND id>? AND id<? AND kind='message' LIMIT 1",
          source.session,
          prompt.after,
          event.id,
        ).length ||
        this.store
          .rows<{ target: string }>(
            "SELECT target FROM outbox WHERE status='sent' AND id>(SELECT id FROM outbox WHERE idem=?)",
            message.idem,
          )
          .some((row) => placeOf(row.target) === placeOf(event.reply_to))
      )
        return;
    }
    const valid = () =>
      this.store.meta(promptKey(prompt.id)) === message.prompt &&
      Date.now() < prompt.expires &&
      this.ports.current(event);
    const row = definitions(this.store, prompt.id)[0];
    const def: Confirmed | undefined = row && JSON.parse(row.value);
    if (
      !def ||
      !sameValue(def.active.spec.setter, source.actor) ||
      !valid() ||
      !(await this.ports.verify(event)) ||
      !(await this.ports.shown(event, message.subject, message.text)) ||
      !valid()
    )
      return;
    const decision = await this.ports.readReply(message.text, event.text);
    if (!decision || !valid()) return;
    if (decision === "deny") {
      this.store.transaction(() => {
        this.store.setMeta(promptKey(prompt.id), JSON.stringify({ ...prompt, declined: true }));
        const turns = this.store.turns;
        turns?.decide(
          turns.from("workflow_lifecycle", prompt.idem.slice("workflow-grant:".length)),
          "paused",
          "grant_revoked",
          source.actor.entry,
        );
      });
      return { declined: true };
    }
    if (await this.recover(prompt.id, prompt.current, { prompt, valid }))
      return { confirmed: true, state: "active" };
    return { confirmed: false, state: "paused" };
  }
}
