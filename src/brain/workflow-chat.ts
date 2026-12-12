import { declarationBundles } from "../agent.config";
import { compileCatalog, type Catalog } from "../connectors/declarations/compile";
import { digest } from "../connectors/declarations/content";
import { feishuWorkflowChannel, workflowDelivery, workflowStanding } from "../connectors/feishu-workflow-channel";
import { DeliveryVoid, isOn, settled } from "../connectors";
import type { Ctx } from "../connectors/declarations";
import { teamWorkflowsEnabled, workflowOntologyActive, type Env } from "../env";
import { computeWorkflowIrDigest, validateRoutingFilters } from "../ontology/filters";
import { readRepoOwnershipProposals } from "../ontology/linker";
import type { ProposedLinkInput, RoutingFilter } from "../ontology/types";
import { registry } from "../registry";
import { scopeName } from "../events";
import { placeOf } from "./reminders";
import type { BrainStore, InboxRow, Row } from "./store";
import { WorkflowGrantRecovery } from "./workflow-grant-recovery";
import type { GrantContext } from "./workflow-grant-notices";
import { has, type Confirmed } from "./workflow-records";
import { WorkflowRuntime } from "./workflow-runtime";
import { teamWorkflowOwner } from "./team-workflows";
import { defaultLimits, sameValue, type WorkSpec, type WorkflowHost } from "./workflow-definition";
import { formatBreakingPinSummary, type BreakingToolChange } from "./workflow-tools";
import { interpretReply } from "../connectors/github-ci-approval";
import { inspectGithub, member, memberStatus, type ChatSource, type InspectFailureReason } from "./workflow-chat-github";
import {
  playbooks,
  renderWorkflow,
  scheduledTurns,
  workflowPin,
  type ChatDraft,
  type WorkflowWords,
} from "./workflow-chat-view";
import { MAX_MESSAGE_TEXT } from "./tools";
import type { StopTarget } from "./budget-control";

export const workflowsInChat = teamWorkflowsEnabled;
let compiled: Catalog | undefined;
async function catalog() {
  return (compiled ??= await compileCatalog([...declarationBundles, feishuWorkflowChannel]));
}

function evidenceKey(subject: string, draft: Pick<ChatDraft, "repository" | "tools" | "events" | "schedule">, windowMs: number): string {
  return JSON.stringify([subject, draft.repository, draft.tools, draft.events, draft.schedule ?? null, windowMs]);
}

type Named = { id: string; name: string; place: string };
type Preview = {
  ref: string;
  hash: string;
  workflow: string;
  place: string;
  source: number;
  request: string;
  draft: string;
  body: string;
  expires: number;
  closed: number;
};
type Ports = {
  verified(event: InboxRow): boolean;
  revisit?(event: InboxRow): Promise<boolean>;
  stillShown?(event: InboxRow, subject: string, text: string): Promise<boolean>;
  send(idem: string, event: InboxRow, text: string): void;
  enqueue?(key: string, source: ChatSource, text: string): void;
  readReply?(question: string, words: string): Promise<"allow" | "deny" | undefined>;
  inspect?: typeof inspectGithub;
  member?: typeof member;
};
const unclear = {
  clarify: "Ask which workflow or preview they mean, or request a fresh preview. No change was confirmed.",
};
const unavailable = {
  clarify: "The current person, conversation, repository access or revision could not be verified. Nothing changed.",
};

// Splitting the exact text keeps provider-sized messages tied to one immutable preview.
function parts(body: string, ref: string) {
  const prefix = "workflow-preview:" + ref;
  const chunks: string[] = [];
  for (let from = 0; from < body.length; ) {
    let end = Math.min(from + MAX_MESSAGE_TEXT, body.length);
    if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1])) end--;
    chunks.push(body.slice(from, end));
    from = end;
  }
  return chunks.map((text, i) => ({ text, idem: i === chunks.length - 1 ? prefix : prefix + ":" + i }));
}

function blockedGuidance(
  reason: InspectFailureReason | "message_edited" | "draft_failed" | "preview_failed",
  language: "en" | "zh-CN",
): { clarify: string; reason: string } {
  const zh = language === "zh-CN";
  const text: Record<typeof reason, string> = {
    message_edited: zh
      ? "原消息发送后被编辑或撤回，系统按防篡改规则停止创建。请直接重新发送一条新消息（不要原地编辑）。"
      : "The original message was edited or recalled after sending. Ask the person to send a fresh message without editing it.",
    not_chat_member: zh
      ? "未能核实发起人在当前对话中的成员身份，请确认机器人仍在群内且发起人为本组织成员。"
      : "Could not verify the requester's membership in this conversation.",
    repo_not_connected: zh
      ? "无法验证目标仓库：请确认使用完整仓库名（owner/repo），并且 GitHub App 已安装且可访问该仓库。"
      : "Could not verify the target repository. Confirm the full owner/repo name and that the GitHub App is installed on it.",
    private_repo_not_linked_to_chat: zh
      ? "目标仓库是私有仓库，在群聊中创建工作流前需先完成「本群 ↔ 仓库」的已验证绑定（否则私有内容不可出库到未绑定群）。可先在群里绑定该仓库，或改在与机器人的私聊中创建。"
      : "This private repository is not yet linked to this group chat. Link the repository to this chat with a verified binding first, or create the workflow in a direct message.",
    chat_link_unverified: zh
      ? "本群的仓库绑定记录缺少已验证的 GitHub App 安装凭据（repo_id / installation），请在群里重新发起一次仓库绑定确认。"
      : "This chat's repository link lacks verified GitHub App installation metadata. Re-link the repository in this chat.",
    personal_grant_missing: zh
      ? "当前操作需要发起人本人的有效 GitHub 账号授权（且具备所需仓库权限），请先完成个人 GitHub 授权后再试。"
      : "This workflow requires an active personal GitHub authorization with sufficient repository permissions.",
    unsupported_event: zh
      ? "请求的触发事件当前不被 GitHub 能力配置支持，请换用已支持的事件（如 watch.pr、watch.issue）或定时计划。"
      : "The requested trigger event is not supported by the GitHub capability configuration.",
    upstream_unavailable: zh
      ? "暂时无法联系 GitHub 或飞书服务核验权限，请稍后重试。"
      : "GitHub or Feishu could not be reached to verify permissions just now. Please try again shortly.",
    draft_failed: zh
      ? "工作流草稿校验未通过（可能因权限范围不匹配），请稍后重试或联系管理员检查日志。"
      : "Workflow draft validation failed.",
    preview_failed: zh
      ? "工作流预览生成未通过（权限或触发绑定校验失败），请检查仓库安装权限与群绑定后重试。"
      : "Workflow preview validation failed (grant or trigger binding check).",
  };
  return { clarify: text[reason], reason };
}

export class WorkflowChat {
  readonly runtime: WorkflowRuntime;
  readonly recovery: WorkflowGrantRecovery;
  constructor(
    private env: Env,
    private storage: DurableObjectStorage,
    private store: BrainStore,
    private ports: Ports,
  ) {
    this.recovery = new WorkflowGrantRecovery(env,storage,store,{
      context: (id,def) => this.recoveryContext(id,def),
      host: async ({source,draft}) => this.host(source,await catalog(),draft),
      send: (key,source,text) => {
        if (!this.ports.enqueue) throw Error("Missing workflow outbox");
        const destination = settled(source.scope,source.session,JSON.parse(source.target));
        if (!destination) throw Error("Missing original workflow destination");
        this.ports.enqueue(key,{...source,target:JSON.stringify(destination)},text);
      },
      readReply: (question, words) => this.readReply(question, words),
      current: event => !!this.source(this.event(event.id)),
      verify: async event => !!this.source(this.event(event.id)) && (!ports.revisit || await ports.revisit(event)),
      shown: async (event,subject,text) => !ports.stillShown || await ports.stillShown(event,subject,text),
    });
    this.runtime = new WorkflowRuntime(env, storage, store, {
      build: async (source, draft) => this.host(source, await catalog(), draft),
      enqueue: (key, source, text) => {
        if (!ports.enqueue) throw Error("Missing workflow outbox");
        ports.enqueue(key, source, text);
      },
      onConnectorBreaking: (id, generation, source, draft, breaking) =>
        this.handleConnectorBreaking(id, generation, source, draft, breaking),
    });
  }

  private async readReply(question: string, words: string) {
    if (this.ports.readReply) return this.ports.readReply(question, words);
    const result = await interpretReply(this.env, question, [], words, "workflow").catch((err) => {
      console.log(JSON.stringify({ workflow_read_reply_error: String(err).slice(0, 200) }));
      return "unreadable" as const;
    });
    if (result === "approve") return "allow" as const;
    if (result === "veto" || result === "stop") return "deny" as const;
  }

  private recoveryContext(id: string, def: Confirmed): GrantContext | undefined {
    const saved = this.store.meta("workflow-chat-context:"+id);
    if (saved) return JSON.parse(saved);
    // Existing dispatch jobs retain the exact destination. Older shadow or paused
    // definitions can recover it from the accepted preview in the original chat.
    const job = has(this.store,"workflow_jobs") && this.store.rows<{source:string;config:string}>(
      "SELECT source,config FROM workflow_jobs WHERE id=?",id)[0];
    if (job) return {source:JSON.parse(job.source),draft:JSON.parse(job.config)};
    if (!has(this.store,"workflow_chat_previews")) return;
    const preview = this.store.rows<Preview>(
      "SELECT p.* FROM workflow_chat_previews p JOIN team_workflows c ON c.kind='confirmation' AND c.tenant=? AND c.id=? AND json_extract(c.value,'$.ref')=p.ref WHERE p.workflow=?",
      def.active.spec.setter.tenant,def.active.confirmation,id)[0];
    if (!preview) return;
    const source = this.source(this.event(Number(def.active.confirmation)));
    const actor = def.active.spec.setter, draft: ChatDraft = JSON.parse(preview.draft);
    if (source && sameValue(source.actor,actor)) return {source,draft};
    // A retained preview receipt also fixes the audience if its inbound message was pruned.
    const receipt = this.store.rows<{target:string}>("SELECT target FROM outbox WHERE idem=? AND status='sent'","workflow-preview:"+preview.ref)[0];
    if (!receipt || actor.entry.issuer !== "feishu") return;
    const [brain,session] = JSON.parse(actor.place);
    const [app_id,tenant_key] = JSON.parse(actor.entry.realm);
    const scope = this.store.scope();
    const target = settled(scope,session,JSON.parse(receipt.target));
    if (brain === scopeName(scope) && target && target.address.app_id === app_id)
      return {source:{actor,scope,session,origin:{app_id,tenant_key},target:JSON.stringify(target)},draft};
  }

  private tables() {
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_chat_gaps(place TEXT,name TEXT COLLATE NOCASE,person TEXT,event INTEGER NOT NULL,idem TEXT NOT NULL,missing TEXT NOT NULL,PRIMARY KEY(place,name,person))",
    );
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_chat_controls(request TEXT PRIMARY KEY, workflow TEXT NOT NULL, generation INTEGER NOT NULL, op TEXT NOT NULL, result TEXT)",
    );
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_chat_names(id TEXT PRIMARY KEY,place TEXT NOT NULL,name TEXT NOT NULL, UNIQUE(place,name COLLATE NOCASE))",
    );
    this.store.sql.exec(
      "CREATE TABLE IF NOT EXISTS workflow_chat_previews(ref TEXT PRIMARY KEY, hash TEXT NOT NULL, workflow TEXT NOT NULL, place TEXT NOT NULL, source INTEGER NOT NULL, request TEXT UNIQUE NOT NULL, draft TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0)",
    );
  }
  sourceOf(event?: InboxRow): ChatSource | undefined {
    return this.source(event);
  }
  private source(event?: InboxRow): ChatSource | undefined {
    if (
      !event ||
      !workflowsInChat(this.env) ||
      !this.ports.verified(event) ||
      event.source !== "feishu" ||
      event.kind !== "message" ||
      !event.reply_to
    )
      return;
    const data = JSON.parse(event.data ?? "{}"),
      principal = JSON.parse(event.principal),
      target = JSON.parse(event.reply_to);
    if (
      principal.kind !== "human" ||
      !principal.explicit ||
      !principal.id ||
      data.card ||
      data.question ||
      data.routed_from ||
      data.about_question ||
      data.reply_only ||
      !data.origin?.app_id ||
      !data.origin?.tenant_key ||
      target.connector !== "feishu" ||
      target.address?.app_id !== data.origin.app_id ||
      !Number.isFinite(data.written_at) ||
      typeof data.message_id !== "string" ||
      !data.message_id
    )
      return;
    const scope = this.store.scope(),
      place = JSON.stringify([scopeName(scope), event.session_key]);
    if (
      !placeOf(event.reply_to) ||
      (scope.kind === "chat" ? target.address.chat_id !== scope.id : scope.kind !== "user" || principal.id !== scope.id)
    )
      return;
    return {
      scope,
      target: event.reply_to,
      session: event.session_key,
      origin: data.origin,
      actor: {
        tenant: scope.tenant,
        place,
        entry: {
          issuer: "feishu",
          realm: JSON.stringify([data.origin.app_id, data.origin.tenant_key]),
          subject: principal.id,
        },
      },
    };
  }
  private previewBy(ref: string) {
    return this.store.rows<Preview>("SELECT * FROM workflow_chat_previews WHERE ref=?", ref)[0];
  }
  private event(id: number) {
    return this.store.rows<InboxRow>("SELECT * FROM inbox WHERE id=?", id)[0];
  }
  private sent(p: Preview) {
    const messages = parts(p.body, p.ref);
    let last;
    for (const part of messages) {
      const row = this.store.rows<Row>(
        "SELECT target,text,sent_at,json_extract(receipt,'$.subject') AS message FROM outbox WHERE idem=? AND status='sent'",
        part.idem,
      )[0];
      if (!row?.message || row.text !== part.text || placeOf(row.target) !== placeOf(this.event(p.source)?.reply_to))
        return;
      last = { message: String(row.message), at: Number(row.sent_at), place: p.place };
    }
    return last;
  }
  private tied(event: InboxRow, p: Preview) {
    const delivered = this.sent(p),
      data = JSON.parse(event.data ?? "{}");
    if (
      !delivered ||
      data.written_at < delivered.at ||
      !this.source(event) ||
      this.source(event)?.actor.place !== p.place ||
      placeOf(event.reply_to) !== placeOf(this.event(p.source)?.reply_to)
    )
      return;
    if (data.replies_to) return data.replies_to === delivered.message && data.replied_directly ? delivered : undefined;
    // Untargeted ordinary answers require exactly one pending delivered preview and adjacency on both sides.
    const open = this.store.rows<Preview>(
      "SELECT * FROM workflow_chat_previews WHERE place=? AND closed=0 AND expires>?",
      p.place,
      Date.now(),
    );
    if (open.length !== 1 || open[0].ref !== p.ref) return;
    if (
      this.store.rows(
        "SELECT 1 FROM inbox WHERE session_key=? AND id>? AND id<? AND kind='message' LIMIT 1",
        event.session_key,
        p.source,
        event.id,
      ).length
    )
      return;
    const later = this.store.rows<Row>(
      "SELECT target FROM outbox WHERE status='sent' AND sent_at>=? AND instr(idem,?)!=1",
      delivered.at,
      "workflow-preview:" + p.ref,
    );
    return later.some((row) => placeOf(row.target) === placeOf(event.reply_to)) ? undefined : delivered;
  }

  private host(
    source: ChatSource,
    c: Catalog,
    draft: ChatDraft,
    opts: {
      valid?: () => boolean;
      answer?: InboxRow;
      ref?: string;
      /**
       * Single-turn in-memory verification cache scoped strictly to one `use()` preview build.
       * Eliminates redundant Feishu membership and GitHub inspection round-trips across
       * `draft()` -> `preview()` -> `evidence()` -> `stands()` -> `prepareWorkflow()`,
       * while leaving `confirm()`, `control()`, and dispatch runtime 100% live-verified.
       */
      prefetched?: {
        members: Set<string>;
        evidence: Map<string, { grant: WorkSpec["grants"][number]; estimate: WorkSpec["estimate"] }>;
      };
    } = {},
  ) {
    const inspect = this.ports.inspect ?? inspectGithub;
    const actor = source.actor;
    const prefetched = opts.prefetched;
    const inPlace = (a: typeof actor) =>
      a.tenant === actor.tenant &&
      a.place === actor.place &&
      a.entry.issuer === actor.entry.issuer &&
      a.entry.realm === actor.entry.realm &&
      !!a.entry.subject;
    const access = async (a: typeof actor) => {
      if (!inPlace(a)) return false;
      if (prefetched?.members.has(a.entry.subject)) return true;
      const ok = await (this.ports.member ?? member)(this.env, { ...source, actor: a });
      if (ok) prefetched?.members.add(a.entry.subject);
      return ok;
    };
    const evidence = async (a: typeof actor, d: ChatDraft, win: number) => {
      if (!inPlace(a)) return;
      const key = evidenceKey(a.entry.subject, d, win);
      const cached = prefetched?.evidence.get(key);
      if (cached) return cached;
      const e = this.ports.inspect
        ? await this.ports.inspect(this.env, { ...source, actor: a }, d, win, false)
        : await inspectGithub(this.env, { ...source, actor: a }, d, win, false, true, {
            memberVerified: prefetched?.members.has(a.entry.subject) === true,
          });
      if (e && "grant" in e) {
        prefetched?.evidence.set(key, e);
        return e;
      }
      return undefined;
    };
    const host: WorkflowHost = {
      catalog: c,
      bundledClass: (ref) =>
        (Object.keys(playbooks) as (keyof typeof playbooks)[]).find(
          (k) => playbooks[k] === ref.key && ref.connector === "github",
        ),
      access: async (a, s, intent) => s.ref === actor.place && intent !== "quota" && (await access(a)),
      evidence: async (a, revision, plan) => {
        if (!inPlace(a) || plan.destination.place !== actor.place) return;
        const proved = await evidence(a, draft, revision.limits.windowMs);
        return proved && { grants: [proved.grant], estimate: proved.estimate };
      },
      resource: (_ref, input, held) => {
        if (!input || typeof input !== "object" || Array.isArray(input) || input.repository !== draft.repository)
          return;
        const grants = JSON.parse(held.grant) as WorkSpec["grants"];
        return grants.length === 1 ? grants[0].resource : undefined;
      },
      validProbe: () => false,
      standsState: async (spec) => {
        if (!inPlace(spec.setter) || spec.plan.destination.place !== actor.place || !isOn(this.env, "github"))
          return "revoked";
        const cached = prefetched?.evidence.get(
          evidenceKey(spec.setter.entry.subject, draft, spec.revision.limits.windowMs),
        );
        if (cached) return sameValue(spec.grants, [cached.grant]) ? "holds" : "revoked";
        const res = await inspect(
          this.env,
          { ...source, actor: spec.setter },
          draft,
          spec.revision.limits.windowMs,
          false,
          false,
        );
        if (res && "blocked" in res && res.blocked === "upstream_unavailable") return "unknown";
        return res && "grant" in res && sameValue(spec.grants, [res.grant]) ? "holds" : "revoked";
      },
      stands: async (spec) => (await host.standsState!(spec)) === "holds",
      canControl: async (a, spec) => {
        if (!inPlace(a) || spec.setter.place !== actor.place || !(await access(a))) return false;
        if (sameValue(a.entry, spec.setter.entry)) return true;
        if (!spec.plan.triggers.every((t) => (t.args.input as { repository: string }).repository === draft.repository))
          return false;
        // The incoming member must qualify for every original action, even when editing the tool list down.
        const now = await evidence(
          a,
          { ...draft, tools: spec.plan.allowedTools.map((t) => t.key) },
          spec.revision.limits.windowMs,
        );
        return !!now && spec.grants.every((g) => g.resource === now.grant.resource);
      },
      beforeConfirm: spec => registry(this.env).indexWorkflowPlace(this.store.scopeName(),[spec.revision.pin.id],
        spec.grants.flatMap(g => g.connector === "github" && g.kind === "personalOAuth" ? [g.grant] : [])),
      changed: (id, receipt, spec, reason) => {
        if (reason === "hop_limit" && this.env.TEAM_WORKFLOWS === "dispatch") {
          const original = settled(source.scope,source.session,JSON.parse(source.target));
          if (original && this.ports.enqueue) {
            const text = draft.language === "zh-CN" ? "「"+draft.name+"」已暂停：工作流的连续触发次数已达到上限。" :
              draft.name+" has paused because the workflow reached its trigger hop limit.";
            this.ports.enqueue("workflow-hop:"+JSON.stringify([id,receipt.generation]),{...source,target:JSON.stringify(original)},text);
          }
        }
        const context = {source:{...source,actor:spec.setter},draft:{...draft,markdown:""}};
        if (receipt.state === "active") this.store.setMeta("workflow-chat-context:"+id,JSON.stringify(context));
        if (receipt.state === "stopped") this.store.sql.exec("DELETE FROM meta WHERE key IN (?,?,?,?)","workflow-missing-notice:"+id,"workflow-chat-context:"+id,"workflow-grant-prompt:"+id,"workflow-grant-notices:"+id);
        this.runtime.changed(id,receipt,context.source,draft);
      },
      readReply: async (ref, words) => {
        const preview = this.previewBy(ref);
        return preview && this.readReply(preview.body, words);
      },
      currentControl: opts.valid,
      currentReply: (id) => !!opts.answer && id === String(opts.answer.id) && !!this.source(this.event(opts.answer.id)),
      shown: async (ref, hash) => {
        const p = this.previewBy(ref);
        if (p?.hash !== hash) return;
        const delivered = this.sent(p);
        if (delivered && this.ports.stillShown) {
          const original = this.event(p.source);
          for (const part of parts(p.body, p.ref)) {
            const receipt = this.store.rows<{ subject: string }>(
              "SELECT json_extract(receipt,'$.subject') AS subject FROM outbox WHERE idem=?",
              part.idem,
            )[0];
            if (!receipt?.subject || !(await this.ports.stillShown(original, receipt.subject, part.text))) return;
          }
        }
        return delivered;
      },
      reply: async (id) => {
        const event = opts.answer && this.event(opts.answer.id),
          preview = opts.ref && this.previewBy(opts.ref);
        if (!event || !preview || id !== String(event.id) || !this.source(event)) return;
        const shown = this.tied(event, preview);
        return shown
          ? { actor, parent: shown.message, text: event.text ?? "", at: JSON.parse(event.data!).written_at }
          : undefined;
      },
    };
    return host;
  }
  private owner(
    source: ChatSource,
    c: Catalog,
    draft: ChatDraft,
    opts?: {
      valid?: () => boolean;
      answer?: InboxRow;
      ref?: string;
      prefetched?: {
        members: Set<string>;
        evidence: Map<string, { grant: WorkSpec["grants"][number]; estimate: WorkSpec["estimate"] }>;
      };
    },
  ) {
    return teamWorkflowOwner(this.env, this.storage, source.actor.tenant, this.host(source, c, draft, opts));
  }

  async use(event: InboxRow, call: string, words: WorkflowWords) {
    const source = this.source(event);
    const ontologyOn = workflowOntologyActive(this.env);
    const reqLang: "en" | "zh-CN" = words.language ?? (/[\u3400-\u9fff]/u.test(event.text ?? "") ? "zh-CN" : "en");
    const block = (reason: InspectFailureReason | "message_edited" | "draft_failed" | "preview_failed", repo?: string) => {
      console.log(JSON.stringify({ workflow_chat_blocked: reason, scope: source?.scope.kind ?? "unknown", repo: repo ?? null }));
      return ontologyOn ? blockedGuidance(reason, reqLang) : unavailable;
    };
    if (!source || !isOn(this.env, "github")) return unavailable;
    const membership = this.ports.member
      ? (await this.ports.member(this.env, source))
        ? "yes"
        : "no"
      : await memberStatus(this.env, source);
    if (membership === "unknown") return block("upstream_unavailable");
    if (membership !== "yes") return block("not_chat_member");
    if (this.ports.revisit && !(await this.ports.revisit(event))) return block("message_edited");
    this.tables();
    const { actor } = source,
      c = await catalog();
    const names = this.store.rows<Named>("SELECT * FROM workflow_chat_names WHERE place=? ORDER BY name", actor.place);
    if (words.operation === "answer") return await this.recovery.answer(event,source) ?? this.answer(event, source, c);
    if (words.operation === "list") {
      const visible = [];
      for (const item of names) {
        const prior = this.last(item.id);
        if (!prior) continue;
        const draft: ChatDraft = JSON.parse(prior.draft);
        if (await this.visible(source, draft)) visible.push({ name: item.name, playbook: draft.playbook });
      }
      return { workflows: visible };
    }
    const name = words.name?.trim();
    if (!name || name.length > 100 || /[\r\n]/.test(name)) return unclear;
    const request = JSON.stringify([event.id, call]);
    const replay = this.store.rows<Preview>("SELECT * FROM workflow_chat_previews WHERE request=?", request)[0];
    if (replay) return { previewQueued: true, note: "The exact preview was already queued; finish this turn." };
    const existing = names.find((n) => n.name.toLowerCase() === name.toLowerCase());
    const control = this.store.rows<{ workflow: string; generation: number; op: string; result: string | null }>(
      "SELECT * FROM workflow_chat_controls WHERE request=?",
      request,
    )[0];
    if (control?.result) return JSON.parse(control.result);
    if ((words.operation === "create") === !!existing) {
      if (ontologyOn && words.operation === "create" && existing) {
        return {
          clarify:
            "A workflow with that name already exists in this conversation. Call operation 'edit' with the same workflowName to generate a fresh preview.",
        };
      }
      return unclear;
    }
    const prior = existing && this.last(existing.id);
    const old: ChatDraft | undefined = prior && JSON.parse(prior.draft);
    if (existing && !old) return unclear;
    if (existing && ["pause", "stop", "delete"].includes(words.operation)) {
      const owner = this.owner(source, c, old!, { valid: () => !!this.source(this.event(event.id)) });
      const current = await owner.current(actor, existing.id);
      if (!current?.active || !this.source(event) || Number(current.active.confirmation) > event.id) return unavailable;
      const op = words.operation as "pause" | "stop" | "delete";
      this.store.sql.exec(
        "INSERT OR IGNORE INTO workflow_chat_controls VALUES(?,?,?,?,NULL)",
        request,
        existing.id,
        current.active.generation,
        op,
      );
      const frozen = this.store.rows<{ workflow: string; generation: number; op: typeof op }>(
        "SELECT * FROM workflow_chat_controls WHERE request=?",
        request,
      )[0];
      if (frozen.workflow !== existing.id || frozen.op !== op) return unclear;
      const done = await owner.control(actor, existing.id, frozen.generation, op);
      if (!done) return unavailable;
      if (op === "delete") await registry(this.env).retireWorkflowPlace(this.store.scopeName(),existing.id);
      return this.store.transaction(() => {
        this.close(existing.id, op === "delete");
        const result = { operation: op, state: done.state };
        this.store.sql.exec(
          "UPDATE workflow_chat_controls SET result=? WHERE request=?",
          JSON.stringify(result),
          request,
        );
        return result;
      });
    }
    if (!["create", "edit", "takeover", "resume"].includes(words.operation)) return unclear;
    if (old && !(await this.visible(source, old))) return unavailable;
    const playbook = words.playbook ?? old?.playbook;
    const validPlaybook = !!playbook && (Object.hasOwn(playbooks, playbook) || (ontologyOn && playbook === "custom"));
    if (!validPlaybook || (old && old.playbook !== playbook)) return unclear;
    const language = words.language ?? old?.language ?? (/[\u3400-\u9fff]/u.test(event.text ?? "") ? "zh-CN" : "en");
    const skill = c.bundles.find((b) => b.bundle.connector === "github");
    const bundledKey = playbook !== "custom" ? playbooks[playbook] : undefined;
    const template = bundledKey ? skill?.bundle.declarations.find((d) => d.kind === "skill" && d.key === bundledKey) : undefined;
    const markdown =
      words.markdown ??
      old?.markdown ??
      (template?.kind === "skill" && skill ? skill.files[template.files[language]] : "");
    let resolvedRepo = (words.repository ?? old?.repository ?? "").toLowerCase();
    const ontologyLinkIds: string[] = [...(old?.ontologyLinkIds ?? [])];
    const ontologyNotes: string[] = [];
    if (ontologyOn && !resolvedRepo && source.scope.kind === "chat") {
      const linked = await registry(this.env).chatRepos(actor.tenant, source.scope.id);
      if (linked.length === 1) {
        resolvedRepo = linked[0].repo.toLowerCase();
        const saved = await registry(this.env).upsertOntologyLinks(actor.tenant, [
          {
            from: `github:repo/${resolvedRepo}`,
            relation: "reports_to_channel",
            to: `feishu:group/${source.scope.id}`,
            confidence: 0.98,
            discoveredBy: "deterministic_host",
            evidence: [
              {
                toolCallId: `chat_repo_link:${source.scope.id}:${linked[0].version}`,
                toolName: "registry_chat_repos",
                trustLevel: "trusted_internal",
                quote: `verified chat_repo_link ${resolvedRepo} (version ${linked[0].version})`,
              },
            ],
          },
        ]);
        for (const l of saved.accepted) {
          if (!ontologyLinkIds.includes(l.id)) ontologyLinkIds.push(l.id);
        }
        ontologyNotes.push(
          language === "zh-CN"
            ? `自动定位本群已绑定仓库 ${resolvedRepo}`
            : `resolved linked repository ${resolvedRepo} from this chat`,
        );
      } else if (linked.length > 1) {
        const list = linked.map((r) => r.repo).join(", ");
        return {
          clarify:
            language === "zh-CN"
              ? `本群绑定了多个仓库（${list}），请先说明要针对哪一个仓库设置工作流。`
              : `This chat is linked to multiple repositories (${list}). Ask which repository this workflow should target.`,
        };
      }
    }
    let filters: RoutingFilter[] | undefined =
      words.filters === null || words.filters === undefined ? old?.filters : words.filters;
    if (filters !== undefined) {
      if (!ontologyOn) filters = undefined;
      else {
        const check = validateRoutingFilters(filters);
        if (!check.ok) return { clarify: `Invalid routing filters: ${check.errors.join("; ")}` };
        if (!filters.length) filters = undefined;
      }
    }
    const rawEvents = words.events ?? old?.events ?? [];
    const wantsReadyForReview = Boolean(
      filters?.some(
        (f) =>
          f.field === "action" &&
          ((f.op === "eq" && f.value === "ready_for_review") ||
            (f.op === "in" && Array.isArray(f.value) && f.value.includes("ready_for_review"))),
      ),
    );
    const events =
      ontologyOn && wantsReadyForReview && rawEvents.includes("watch.pr") && !rawEvents.includes("watch.pr.state")
        ? [...rawEvents, "watch.pr.state"]
        : rawEvents;
    const draft: ChatDraft = {
      name,
      playbook,
      language,
      repository: resolvedRepo,
      markdown,
      events,
      ...(filters ? { filters } : {}),
      ...(ontologyLinkIds.length ? { ontologyLinkIds } : {}),
      ...(ontologyNotes.length ? { ontologyNotes } : {}),
      schedule: words.schedule === "" ? null : (words.schedule ?? old?.schedule ?? null),
      timeZone: words.timeZone ?? old?.timeZone ?? null,
      tools: words.tools ?? old?.tools ?? ["github_read"],
      stopWhen: words.stopWhen ?? old?.stopWhen ?? "",
    };
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(draft.repository) ||
      !draft.markdown.trim() ||
      !draft.stopWhen.trim() ||
      !draft.tools.length ||
      draft.events.length > 16 ||
      draft.tools.length > 16 ||
      (!draft.schedule && !draft.events.length)
    )
      return {
        clarify:
          "Ask for the repository, playbook text, triggers or schedule, tools and stop condition that are still missing.",
      };
    if (draft.schedule) {
      if (!draft.timeZone || !scheduledTurns(draft.schedule))
        return { clarify: "Ask for an explicit daily, weekday, weekly or interval schedule and IANA time zone." };
      try {
        new Intl.DateTimeFormat("en", { timeZone: draft.timeZone });
      } catch {
        return { clarify: "Ask for the schedule’s IANA time zone." };
      }
    }
    const pin = (kind: string, key: string) => workflowPin(c, "github", kind, key);
    const turnCache = {
      members: new Set<string>([actor.entry.subject]),
      evidence: new Map<string, { grant: WorkSpec["grants"][number]; estimate: WorkSpec["estimate"] }>(),
    };
    const owner = this.owner(source, c, draft, { prefetched: turnCache });
    const current = existing && (await owner.current(actor, existing.id));
    if (current?.active && Number(current.active.confirmation) > event.id) return unclear;
    if (existing && (!current || (words.operation === "resume" && current.active?.state !== "paused"))) return unclear;
    if (
      existing &&
      !current?.active &&
      prior &&
      !sameValue(this.source(this.event(prior.source))?.actor ?? null, actor)
    )
      return unavailable;
    const gap = this.store.rows<{ event: number; idem: string; missing: string }>(
      "SELECT event,idem,missing FROM workflow_chat_gaps WHERE place=? AND name=? AND person=?",
      actor.place,
      name,
      actor.entry.subject,
    )[0];
    if (gap && (JSON.parse(gap.missing) as string[]).some((key) => !draft.events.includes(key))) {
      const notice = this.store.rows<Row>("SELECT sent_at,text FROM outbox WHERE idem=? AND status='sent'", gap.idem)[0];
      const at = JSON.parse(event.data!).written_at;
      if (
        !notice ||
        event.id <= gap.event ||
        at < notice.sent_at ||
        (await this.readReply(String(notice.text), event.text ?? "")) !== undefined ||
        (draft.schedule &&
          !/(?:schedule|poll|interval|hour|daily|weekly|every|at \d|改为|定时|轮询|每|周[一二三四五六日天])/iu.test(
            event.text ?? "",
          ))
      )
        return {
          clarify:
            "Ask whether the person wants to change the unavailable triggers. Wait for a separate choice before showing a revised preview.",
        };
    }
    const unknownTools = draft.tools.filter(
      (key) => !skill?.bundle.declarations.some((d) => d.kind === "tool" && d.key === key),
    );
    if (unknownTools.length)
      return {
        clarify:
          ontologyOn && language === "zh-CN"
            ? `当前工作流暂不支持所请求的能力（${unknownTools.join("、")}），已保持现有配置不变。目前 GitHub 工作流支持：只读查看仓库与 PR 内容（只读评审）、在 PR/Issue 发表普通总评论（暂不支持自动发代码行内 inline 评论）、增删标签或指派人，以及需逐次人工批准的正式评审/合并操作。请用友好清晰的大白话向用户说明暂不支持的部分，给出最接近的可行替代方案（例如先用 PR 普通总评论 + 群内摘要，或继续保持只在群里汇报），并询问用户希望如何调整。`
            : ontologyOn
              ? `The requested workflow capability (${unknownTools.join(", ")}) is not supported yet, so nothing was changed. GitHub workflows currently support read-only inspection, general PR/issue comments (not automated inline line-by-line review comments yet), label/assignee updates, and per-action approved formal reviews/merges. Reply warmly in plain language explaining the limitation, suggest the closest supported alternative (e.g. a general PR summary comment plus a group summary, or keeping read-only group reports), and ask how they want to proceed.`
              : "A requested workflow tool is unavailable. Explain the gap and ask which supported effects are wanted.",
      };
    const missing = draft.events.filter(
      (key) => !skill?.bundle.declarations.some((d) => d.kind === "trigger" && d.source === "event" && d.key === key),
    );
    const windowMs = defaultLimits(playbook).windowMs;
    const proof = missing.length
      ? {
          guidance:
            language === "zh-CN"
              ? `当前工作流暂不支持所请求的触发事件（${missing.join("、")}），所以没有改动现有配置。目前支持由新建/更新 PR、PR 评审、Issue、CI 检查或定时计划触发；如果你希望换成其中一种触发方式，告诉我即可为你生成新预览。`
              : `This connector does not yet support the requested trigger event (${missing.join(", ")}), so nothing was changed. Supported triggers include PR open/state/review, issues, CI checks, or a recurring schedule—let me know which alternative you prefer and I will prepare a new preview.`,
        }
      : this.ports.inspect
        ? await this.ports.inspect(this.env, source, draft, windowMs, true)
        : await inspectGithub(this.env, source, draft, windowMs, true, true, { memberVerified: true });
    if (!proof || !this.source(event)) return unavailable;
    if ("linkWait" in proof) return { linkWait: proof.linkWait };
    if ("blocked" in proof) return block(proof.blocked, draft.repository);
    if ("guidance" in proof) {
      const idem = "workflow-guidance:" + (await digest([request, actor]));
      return this.store.transaction(() => {
        this.store.sql.exec(
          "INSERT OR REPLACE INTO workflow_chat_gaps VALUES(?,?,?,?,?,?)",
          actor.place,
          name,
          actor.entry.subject,
          event.id,
          idem,
          JSON.stringify(draft.events),
        );
        this.ports.send(idem, event, proof.guidance);
        return { guidance: "Setup guidance was queued in the conversation. Wait for the person's separate choice." };
      });
    }
    if ("grant" in proof) {
      turnCache.evidence.set(evidenceKey(actor.entry.subject, draft, windowMs), proof);
    }
    // Kick off best-effort read-only CODEOWNERS discovery concurrently with owner.draft()/owner.preview().
    // Proposals are persisted to Registry DO only after preview creation succeeds so failed drafts
    // never leave unseen proposed links behind.
    const discoverPromise = ((): Promise<{ proposals: ProposedLinkInput[]; rawMap: Record<string, string> }> => {
      if (!ontologyOn || !("grant" in proof) || this.ports.inspect) {
        return Promise.resolve({ proposals: [], rawMap: {} });
      }
      const repoId = Number(proof.grant.resource);
      if (!Number.isSafeInteger(repoId) || repoId <= 0) {
        return Promise.resolve({ proposals: [], rawMap: {} });
      }
      let installation: string | undefined;
      try {
        const parsed = JSON.parse(proof.grant.basisRevision);
        if (Array.isArray(parsed) && typeof parsed[1] === "string") installation = parsed[1];
      } catch {
        // Non-JSON basisRevision (e.g. anonymous/personal grant or unit-test stub).
      }
      return readRepoOwnershipProposals(this.env, actor.tenant, draft.repository, repoId, installation).catch(() => ({
        proposals: [],
        rawMap: {},
      }));
    })();
    const plan = this.buildWorkflowPlan(c, source, draft);
    const scope = { kind: source.scope.kind === "chat" ? ("group" as const) : ("team" as const), ref: actor.place };
    const [prepared, discoveredRead] = await Promise.all([
      (async () => {
        let candidate =
          current?.candidate ??
          (await owner.draft(
            actor,
            scope,
            playbook,
            markdown,
            request,
            !words.markdown && template && bundledKey ? { bundle: pin("skill", bundledKey), language } : undefined,
          ));
        if (candidate && current && (await owner.read(actor, candidate))?.revision.markdown !== markdown)
          candidate = await owner.edit(actor, candidate, markdown);
        if (!candidate) return { ok: false as const, failed: "draft_failed" as const };
        const preview = await owner.preview(
          actor,
          candidate,
          current?.active?.generation ?? null,
          plan,
          words.operation !== "takeover",
        );
        if (!preview || !this.source(event)) return { ok: false as const, failed: "preview_failed" as const };
        return { ok: true as const, candidate, preview };
      })(),
      discoverPromise,
    ]);
    if (!prepared.ok) return block(prepared.failed, draft.repository);
    const { candidate, preview } = prepared;
    if (ontologyOn && "grant" in proof) {
      const discovered = discoveredRead.proposals.length
        ? (
            await registry(this.env)
              .upsertOntologyLinks(actor.tenant, discoveredRead.proposals, discoveredRead.rawMap)
              .catch(() => ({ accepted: [] }))
          ).accepted
        : [];
      for (const l of discovered) {
        if (!ontologyLinkIds.includes(l.id)) ontologyLinkIds.push(l.id);
      }
      if (discovered.length) {
        const summary = discovered
          .slice(0, 4)
          .map((l) => `${l.scopeNote ?? "*"} → @${l.from.replace(/^github:user\//, "")}`)
          .join(", ");
        ontologyNotes.push(
          language === "zh-CN"
            ? `从默认分支 CODEOWNERS 识别模块负责人：${summary}`
            : `module owners from default-branch CODEOWNERS: ${summary}`,
        );
      }
      if (ontologyLinkIds.length) draft.ontologyLinkIds = ontologyLinkIds;
      if (ontologyNotes.length) draft.ontologyNotes = ontologyNotes;
      draft.irDigest = await computeWorkflowIrDigest({
        playbook: draft.playbook,
        repository: draft.repository,
        events: draft.events,
        schedule: draft.schedule,
        timeZone: draft.timeZone,
        filters: draft.filters ?? [],
        tools: draft.tools,
        markdown: draft.markdown,
        stopWhen: draft.stopWhen,
        ontologyLinkIds: draft.ontologyLinkIds ?? [],
      });
    }
    const body = renderWorkflow(name, preview.spec, language, this.env.TEAM_WORKFLOWS!, {
      filters: draft.filters,
      ontologyNotes: draft.ontologyNotes,
      plain: ontologyOn && Boolean(draft.playbook === "custom" || draft.filters?.length || draft.ontologyNotes?.length),
    });
    return this.store.transaction(() => {
      const id = candidate.id;
      this.store.sql.exec("INSERT OR IGNORE INTO workflow_chat_names VALUES (?,?,?)", id, actor.place, name);
      if (
        !this.store.rows(
          "SELECT 1 FROM workflow_chat_names WHERE id=? AND place=? AND name=? COLLATE NOCASE",
          id,
          actor.place,
          name,
        ).length
      )
        return unclear;
      this.close(id, false);
      this.store.sql.exec(
        "DELETE FROM workflow_chat_gaps WHERE place=? AND name=? AND person=?",
        actor.place,
        name,
        actor.entry.subject,
      );
      this.store.sql.exec(
        "INSERT INTO workflow_chat_previews VALUES(?,?,?,?,?,?,?,?,?,0)",
        preview.ref,
        preview.digest,
        id,
        actor.place,
        event.id,
        request,
        JSON.stringify(draft),
        body,
        preview.spec.expiresAt,
      );
      for (const part of parts(body, preview.ref)) this.ports.send(part.idem, event, part.text);
      return {
        previewQueued: true,
        note: "The exact preview is the normal chat reply; finish without another message.",
      };
    });
  }

  /** Shared single-source plan builder used by both `use()` and `handleConnectorBreaking()`. */
  private buildWorkflowPlan(c: Catalog, source: ChatSource, draft: ChatDraft): WorkSpec["plan"] {
    const pin = (kind: string, key: string) => workflowPin(c, "github", kind, key);
    const input = { repository: draft.repository };
    const triggers: WorkSpec["plan"]["triggers"] = draft.events.map((key) => ({
      definition: pin("trigger", key),
      args: { input },
    }));
    if (draft.schedule) {
      triggers.push({
        definition: pin("trigger", "schedule.recurring"),
        args: {
          input: { connector: "github", ...input, resources: [] },
          schedule: { expression: draft.schedule, timeZone: draft.timeZone! },
        },
      });
    }
    return {
      triggers,
      allowedTools: draft.tools.map((t) => pin("tool", t)),
      stopWhen: draft.stopWhen,
      destination: {
        channel: {
          ...workflowPin(c, "feishu", "channel", "conversation"),
          kind: source.scope.kind === "chat" ? "group" : "direct",
        },
        place: source.actor.place,
      },
    };
  }

  /**
   * Handles a genuine breaking connector update after WorkflowRuntime suspends the active job:
   * - If the workflow's tools/triggers still exist in the live catalog (e.g. semantic revision bump
   *   or risk-tier escalation), automatically generates and sends a ready-to-confirm fresh preview
   *   explaining what changed so the setter can resume with ONE single "同意" reply (1 turn vs 2).
   * - Otherwise (e.g. a tool was removed, or preview cannot be verified), falls back to a concise
   *   pause notice naming the exact breaking change.
   */
  private async handleConnectorBreaking(
    id: string,
    pausedFromGeneration: number,
    source: ChatSource,
    draft: ChatDraft,
    breaking: BreakingToolChange[],
  ): Promise<void> {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    this.tables();
    const language = draft.language ?? "zh-CN";
    const reasonText = formatBreakingPinSummary(breaking, language);
    const settledTarget = settled(source.scope, source.session, JSON.parse(source.target));

    const sendFallback = () => {
      if (!settledTarget || !this.ports.enqueue) return;
      const text =
        language === "zh-CN"
          ? `「${draft.name}」因连接器不兼容更新已自动暂停：${reasonText}。如需继续，请告诉我调整方案或发「恢复工作流 ${draft.name}」。`
          : `“${draft.name}” paused automatically due to a breaking connector update (${reasonText}). Let me know how you want to adjust it or ask to resume “${draft.name}”.`;
      this.ports.enqueue(
        "workflow-notice:" + JSON.stringify(["connector_updated", id, pausedFromGeneration]),
        { ...source, target: JSON.stringify(settledTarget) },
        text,
      );
    };

    try {
      const c = await catalog();
      const skill = c.bundles.find((b) => b.bundle.connector === "github");
      const recoverableTools =
        Boolean(skill) &&
        !breaking.some((b) => b.reason === "connector_removed" || b.reason === "tool_removed") &&
        draft.tools.every((key) => skill!.bundle.declarations.some((d) => d.kind === "tool" && d.key === key)) &&
        draft.events.every((key) =>
          skill!.bundle.declarations.some((d) => d.kind === "trigger" && d.source === "event" && d.key === key),
        );
      if (!recoverableTools) return sendFallback();

      const owner = this.owner(source, c, draft);
      const current = await owner.current(source.actor, id);
      if (!current?.active || current.active.state !== "paused" || !current.candidate) return sendFallback();

      const request = JSON.stringify(["connector_updated", id, current.active.generation]);
      const already = this.store.rows<Preview>("SELECT * FROM workflow_chat_previews WHERE request=?", request)[0];
      if (already) return;

      const prior = this.last(id);
      const candidateEventIds = [prior?.source, Number(current.active.confirmation)].filter(
        (n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0,
      );
      let originalEvent: InboxRow | undefined;
      for (const eid of candidateEventIds) {
        const row = this.event(eid);
        const src = row && this.source(row);
        if (row && src && sameValue(src.actor, source.actor)) {
          originalEvent = row;
          break;
        }
      }
      if (!originalEvent) return sendFallback();

      const plan = this.buildWorkflowPlan(c, source, draft);
      const preview = await owner.preview(source.actor, current.candidate, current.active.generation, plan, true);
      if (!preview) return sendFallback();

      const ontologyOn = workflowOntologyActive(this.env);
      const header =
        language === "zh-CN"
          ? `「${draft.name}」因连接器不兼容更新已暂停（${reasonText}）。以下是适配新版后的工作流预览，直接回复本条消息「同意」即可一键恢复（回复「拒绝」保持暂停）：\n\n`
          : `“${draft.name}” paused due to a breaking connector update (${reasonText}). Here is the updated preview—reply “agree” directly to this message to resume in one step, or “decline” to stay paused:\n\n`;
      const body =
        header +
        renderWorkflow(draft.name, preview.spec, language, this.env.TEAM_WORKFLOWS!, {
          filters: draft.filters,
          ontologyNotes: draft.ontologyNotes,
          plain: ontologyOn && Boolean(draft.playbook === "custom" || draft.filters?.length || draft.ontologyNotes?.length),
        });

      this.store.transaction(() => {
        this.close(id, false);
        this.store.sql.exec(
          "INSERT INTO workflow_chat_previews VALUES(?,?,?,?,?,?,?,?,?,0)",
          preview.ref,
          preview.digest,
          id,
          source.actor.place,
          originalEvent.id,
          request,
          JSON.stringify(draft),
          body,
          preview.spec.expiresAt,
        );
        for (const part of parts(body, preview.ref)) {
          if (settledTarget && this.ports.enqueue) {
            this.ports.enqueue(part.idem, { ...source, target: JSON.stringify(settledTarget) }, part.text);
          } else {
            this.ports.send(part.idem, originalEvent, part.text);
          }
        }
      });
    } catch (err) {
      console.log(
        JSON.stringify({
          workflow_breaking_preview_fallback: true,
          id,
          error: err instanceof Error ? err.message.slice(0, 160) : String(err),
        }),
      );
      sendFallback();
    }
  }

  private last(id: string) {
    return this.store.rows<Preview>(
      "SELECT * FROM workflow_chat_previews WHERE workflow=? ORDER BY CASE closed WHEN 0 THEN 0 WHEN 2 THEN 1 ELSE 2 END, rowid DESC LIMIT 1",
      id,
    )[0];
  }
  private async visible(source: ChatSource, draft: ChatDraft) {
    const e = await (this.ports.inspect ?? inspectGithub)(
      this.env,
      source,
      { ...draft, tools: ["github_read"], events: [] },
      defaultLimits(draft.playbook).windowMs,
      false,
    );
    return !!e && "grant" in e;
  }
  private close(id: string, remove: boolean) {
    this.store.sql.exec("UPDATE workflow_chat_previews SET closed=1 WHERE workflow=? AND closed=0", id);
    if (remove) {
      this.store.sql.exec("DELETE FROM workflow_chat_previews WHERE workflow=?", id);
      this.store.sql.exec("DELETE FROM workflow_chat_names WHERE id=?", id);
    }
  }
  private async answer(event: InboxRow, source: ChatSource, c: Catalog) {
    const ontologyOn = workflowOntologyActive(this.env);
    const fail = (step: string, extra?: Record<string, unknown>) => {
      console.log(JSON.stringify({ workflow_answer_reject: step, ...(extra ?? {}) }));
      return ontologyOn ? { ...unclear, diagnostic: step } : unclear;
    };
    const rows = this.store.rows<Preview>(
      "SELECT * FROM workflow_chat_previews WHERE place=? AND closed=0 AND expires>?",
      source.actor.place,
      Date.now(),
    );
    const matches = rows.filter((p) => this.tied(event, p));
    if (matches.length !== 1) {
      const data = JSON.parse(event.data ?? "{}") as { replies_to?: string; replied_directly?: boolean; written_at?: number };
      return fail(rows.length === 0 ? "no_open_preview" : "preview_not_tied", {
        openCount: rows.length,
        matchedCount: matches.length,
        hasRepliesTo: Boolean(data.replies_to),
        repliedDirectly: Boolean(data.replied_directly),
        sentStatus: rows.map((p) => {
          const d = this.sent(p);
          return {
            hasSent: Boolean(d),
            sameReplyTarget: Boolean(d && data.replies_to === d.message),
            afterDelivered: Boolean(d && typeof data.written_at === "number" && data.written_at >= d.at),
          };
        }),
      });
    }
    const p = matches[0],
      draft: ChatDraft = JSON.parse(p.draft);
    const initial = this.event(p.source);
    if (!initial || !this.source(initial)) return fail("initial_source_missing");
    if (this.ports.revisit) {
      if (!(await this.ports.revisit(initial))) return fail("revisit_initial_failed");
      if (!(await this.ports.revisit(event))) return fail("revisit_event_failed");
    }
    const owner = this.owner(source, c, draft, { answer: event, ref: p.ref });
    const done = await owner.confirm(p.ref, p.hash, String(event.id));
    if (!done && !(await owner.declined(source.actor, p.ref))) return fail("confirm_rejected");
    this.store.sql.exec("UPDATE workflow_chat_previews SET closed=? WHERE ref=?", done ? 2 : 1, p.ref);
    if (done && workflowOntologyActive(this.env) && draft.ontologyLinkIds?.length) {
      await registry(this.env).recordOntologyFeedback(
        source.actor.tenant,
        draft.ontologyLinkIds.map((linkId) => ({
          at: Date.now(),
          linkId,
          kind: "accepted_as_is" as const,
          actor: source.actor.entry.subject,
        })),
      );
    }
    return done
      ? { confirmed: true, name: draft.name, ...(draft.irDigest ? { irDigest: draft.irDigest } : {}), ...done, shadow: this.env.TEAM_WORKFLOWS === "shadow" }
      : { declined: true };
  }
  private channelContext(source: ChatSource, call: string): Ctx {
    const { actor } = source;
    return {
      tenant: actor.tenant,
      agent: actor.tenant,
      entry: actor.entry,
      person: null,
      event: call,
      trace: call,
      place: actor.place,
      resource: actor.place,
      definitionDigest: feishuWorkflowChannel.adapterDigest,
    };
  }

  async deliver<T extends { subject: string } | void>(
    idem: string,
    target: string,
    text: string,
    send: () => Promise<T>,
  ) {
    const ref = idem.slice("workflow-preview:".length).split(":")[0];
    const id = idem.startsWith("workflow-preview:")
      ? this.previewBy(ref)?.source
      : this.store.rows<{ event: number }>("SELECT event FROM workflow_chat_gaps WHERE idem=?", idem)[0]?.event;
    const source = id && this.source(this.event(id));
    if (!source || placeOf(target) !== placeOf(source.target)) throw new DeliveryVoid("Workflow destination changed");
    return workflowDelivery(this.channelContext(source, idem), idem, text, send);
  }

  async gate(row: Row) {
    if (!workflowsInChat(this.env)) return false;
    this.tables();
    const idem = String(row.idem);
    if (idem.startsWith("workflow-guidance:")) {
      const gap = this.store.rows<{ event: number }>("SELECT event FROM workflow_chat_gaps WHERE idem=?", idem)[0];
      const event = gap && this.event(gap.event),
        source = this.source(event);
      return (
        !!source &&
        placeOf(row.target) === placeOf(source.target) &&
        (await (this.ports.member ?? member)(this.env, source))
      );
    }
    const p = this.previewBy(idem.slice("workflow-preview:".length).split(":")[0]);
    if (!p || p.closed || p.expires <= Date.now()) return false;
    const pieces = parts(p.body, p.ref),
      i = pieces.findIndex((piece) => piece.idem === idem);
    if (i < 0 || pieces[i].text !== row.text) return false;
    if (i > 0) {
      const prior = this.store.rows<Row>("SELECT status FROM outbox WHERE idem=?", pieces[i - 1].idem)[0];
      if (prior?.status === "pending") return { hold: Date.now() + 2000 };
      if (prior?.status !== "sent") return false;
    }
    const original = this.event(p.source),
      source = original && this.source(original);
    if (
      !source ||
      placeOf(row.target) !== placeOf(source.target) ||
      (this.ports.revisit && !(await this.ports.revisit(original)))
    )
      return false;
    const draft: ChatDraft = JSON.parse(p.draft),
      owner = this.owner(source, await catalog(), draft);
    return workflowStanding(
      this.channelContext(source, idem),
      async () => !!(await owner.pending(source.actor, p.ref)) && !!this.source(this.event(p.source)),
    );
  }
  /** Evaluate the existing workflow owner's control policy for this exact firing and saved generation. */
  async mayStopBatch(batch: string, entry: ChatSource["actor"]["entry"]): Promise<boolean> {
    const job = this.store.rows<{id:string; generation:number; source:string; config:string}>(`SELECT j.id,j.generation,j.source,j.config FROM workflow_jobs j
      JOIN workflow_batches b ON j.id=b.binding AND j.generation=b.generation WHERE b.id=?`,batch)[0];
    if (!job) return false;
    const source: ChatSource = JSON.parse(job.source);
    if (entry.issuer !== source.actor.entry.issuer || entry.realm !== source.actor.entry.realm) return false;
    const actor = { ...source.actor, entry };
    const owner = this.owner({...source,actor},await catalog(),JSON.parse(job.config));
    return !!await owner.mayControl(actor,job.id) && this.store.rows("SELECT 1 FROM workflow_jobs WHERE id=? AND generation=?",job.id,job.generation).length > 0;
  }

  async stopTargets(event: InboxRow): Promise<StopTarget[]> {
    const source = this.source(event);
    if (!source || (this.ports.revisit && !(await this.ports.revisit(event)))) return [];
    this.tables();
    const c = await catalog(),
      targets: StopTarget[] = [];
    for (const item of this.store.rows<Named>("SELECT * FROM workflow_chat_names WHERE place=?", source.actor.place)) {
      const p = this.last(item.id);
      if (!p) continue;
      const owner = this.owner(source, c, JSON.parse(p.draft), { valid: () => !!this.source(this.event(event.id)) });
      const current = await owner.current(source.actor, item.id),
        active = current?.active;
      if (!active || active.state === "stopped") continue;
      if (!sameValue(active.spec.setter, source.actor) && !(await owner.mayControl(source.actor, item.id))) continue;
      targets.push({
        key: "workflow:" + item.id + ":" + active.generation,
        kind: "workflow",
        label: item.name,
        stop: async (valid) => {
          if (!valid()) return false;
          const done = await owner.control(source.actor, item.id, active.generation, "stop");
          if (done) this.close(item.id, false);
          return !!done;
        },
      });
    }
    return targets;
  }
}
