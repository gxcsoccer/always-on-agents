import { publicAuthEnabled } from "../public-authorization";
import { stopConsoleTimer, consoleTimer, timerDependants, requestTimerPrompt, resumeTimer, type TimerResumeInput } from "./console-timer";
import { consoleTimerBatch, timerCandidates, type TimerCandidate } from "./console-timer-list";
import { projectBindings, type BindingKey } from "./directory-bindings";
import { BrainChannelDirectory } from "./channel-directory";
import { directoryPilot, worksMode } from "../channel-directory-config";
import { projectWorks, type WorkKey } from "./directory-works";
import type { DirectoryChange } from "../channel-directory-index";
import { appendImpact, type Affects } from "../workflow-types";
import { adminAttribution, linkIsCurrent, liveViewerAdmin, viewerChatEntry, type ConnectorViewer, type WorkflowViewer } from "../connector-viewer";
import { linkingEnabled, type ChatPerson } from "../person-links/types";
import { canonicalTurnIdSql, hasTurnRecords, purgeTurnRecords } from "./turn-runs";
import { mayStopTurn } from "./turn-stops";
import { actingFor, ownedBy } from "../person-identity";
import { verifiedGithubEntry } from "../connectors/github-viewer";
import { lowReply, lowHolds } from "./github-low-approvals";
import { githubWriteMode } from "../connectors/github-dispatch";
import { shadow } from "../connector-shadow";
import { observeDisclosure } from "../connectors/github-disclosure-shadow";
import { reviewSourcesVisible } from "../connectors/github-personal-review";
/**
 * The Brain: one Durable Object per scope (a user, a group chat, a repository).
 *
 * It owns the five primitives of an always-on agent for that scope:
 *   inbox   - every trigger is written here first, deduplicated, and only then acted on
 *   timers  - a due timer becomes an inbox event; it never runs the agent directly
 *   memory  - files that survive between runs
 *   tasks   - work handed to worker agents, whose reports come back as inbox events
 *   outbox  - messages to deliver, retried independently of the run that wrote them
 *
 * A run is a short loop: claim a batch of events, call the model, execute its tool calls, repeat
 * until it stops. The loop runs inside this object, and after every step the transcript is on disk,
 * so a run interrupted by a deploy or a crash continues from where it was instead of starting over.
 *
 * Only alarm() executes runs, and alarms never overlap, so there is at most one run at a time.
 * Every write after an await re-checks that the run is still the active one.
 */
import { notSteered, reviewReceiptText, taskReview } from "./pr-review";
import { guidanceEnabled } from "../connectors/github-capabilities";
import { DurableObject } from "cloudflare:workers";

import { DeliveryVoid } from "../connectors/types";
import { placeKind, settled, shows, unshown, amend, aside, closeInvitation, currentRevision, immutableInbox, holds, canRevisit, deliver, direct, offeredFor, pictures, quoted, received, standingOf, saysWhoWrites, stillIs, toolsOf, toolsOn, trusts, unreceived, wanted, writes } from "../connectors";
import { webMessages, webQuote, webSessionKey, ensureWebTimeline } from "../web/history";
import type { WithheldReason } from "../run-panel";
import { workSpan } from "../work-trace";
import { WORK_PAGE_SIZE, workOrder } from "../web/work-list";
import { recordWorkSpan, listWorks, workTitle, workRow, workDetail, decisionFor } from "../web/works";
import { groupConversation } from "./group-conversation";
import type { GroupReportAccess } from "../group-report-access";
import { teamWorkflowsEnabled, workflowOntologyActive, workflowOntologyEnabled, type Env } from "../env";
import { type InboundEvent, type Principal, privateSessionKey, scopeName, isPrivateSession, type Target, type WorkerEventKind } from "../events";
import { messageText, respond } from "../model/openai";
import { standsInChat } from "../connectors/feishu-docs";
import { readingIdentity, showableReminderGrant } from "../connectors/github-read";
import { collectAnchors, delegationOf, sayOnScope, delegationStands, type Mark, markOf, sayLapsed, syncHolders, timersGone, toSync, usedWell, keptAnchorsHold, keptAnchorsNow } from "./delegation";
import { timerDelegationSummary, UNDELIVERED_FOR_MS, queueNotice, calledOff as confirmCalledOff, noticeText as confirmText, stranded as strandedOf, strandedWake, delivered as confirmDelivered, pendingOf as confirmPending, redact as confirmRedact, undeliverable as confirmUndeliverable } from "./reminder-confirm";
import { reposIn } from "../connectors/repos-in";
import { AMBIENT_RETENTION_MS, type WatchNotice, registry } from "../registry";
import { firstWorker, guidance, workerKnown, workerNamed, workers } from "../workers";
import { migrate } from "./schema";
import { BrainStore, type RunRow, type InboxRow, type Row, type Wakes } from "./store";
import { Outbox } from "./outbox";
import { History } from "./history";
import { Reminders } from "./reminders";
import { Revisions, standingOfMark } from "./revisions";
import { quotes } from "./approval";
import { approvalPrompt, Tasks } from "./tasks";
import { Marks } from "./marks";
import { type Listening, SideChat, listeningLine } from "./side-chat";
import { Timers } from "./timers";
import { keepCiControl, stopped } from "./ci-controls";
import { OperationRunner, type HeldOperation } from "./github-operation-runner";
import { operationInvitation, operationPlaceStands } from "../connectors/github-propose-operation";
import type { OperationReceipt } from "../connectors/github-approved-write";
import { GitHubOperations, type OperationAnswer } from "./github-operations";
import { OperationChat, type VerifiedChatInput } from "./github-operation-chat";
import type { OperationAuth, OperationRequest, OperationDecision } from "../connectors/github-operation";
import { CiPush } from "./ci-push";
import type { CiTask, CiPatch, CiComment } from "../connectors/github-ci-approval";
import { CiFollowup } from "./ci-followup";
import type { CiSignal } from "../connectors/github-ci-events";
import { Watch } from "./watch";
import type { Dest, Mentioned, Opened, SetterEvent, Update } from "../connectors/github-watch";
import { type Continuation, HAND_OVER, Requests } from "./requests";
import { currentRevisionFeishu, deliveredReplyText } from "../connectors/feishu";
import { workflowPage, stopWorkflow, type ProvenWorkflowPlace, type StopInput } from "./workflow-console";
import { grantImpact, legacyWorkflowIndex, pauseGrantDependents, restoreAccountTimers } from "./workflow-grant-impact";
import type { GrantImpact, RevokedGrant } from "../workflow-types";
import { WorkflowChat } from "./workflow-chat";
import { McpWorkflowRunner } from "../ontology/mcp-workflow-runner";
import { BudgetControl } from "./budget-control";
import { RunTools, unheard } from "./run-tools";
import { type PlatformStanding, basisHolds, basisHoldsNow, basisOf, collectBases, missingBaseline, pinsOf, resolveBasis } from "./basis";
import { Runner } from "./runner";
import { limitsFrom } from "../limits";

/** Events arriving within this window are answered in one run. */
const BATCH_WINDOW_MS = 2_000;
/** How long finished records are kept before housekeeping removes them. */
const RETAIN_RECORDS_MS = 30 * 86_400_000;
/** How often, at most, a scope says to the registry that it is there. */
const LISTED_EVERY_MS = 3_600_000;
/** How soon, at the earliest, it is tried again where the registry could not be told. */
const LISTED_RETRY_MS = 60_000;
const RETAIN_AUDIT_MS = 365 * 86_400_000;
/** A conversation keeps at least this many recent transcript items, however old. */
const RETAIN_ITEMS_PER_SESSION = 200;




/** What follows work let go to be sent under an executor's attempt, not confirmed claimed yet: by its request (see BrainAgent.settleSending). */
const SEND_ATTEMPT = "send_attempt:";


export class BrainAgent extends DurableObject<Env> {
  /** The database, shared with every part of this Brain. */
  readonly #store: BrainStore;
  readonly #directory?: BrainChannelDirectory;
  /** Calls in this invocation whose result came from a connector's tool, until they are recorded. */
  readonly #outside = new Set<string>();
  /** Requests that wait, and guards: the same database and transactions, in a file of their own. */
  readonly #requests: Requests;
  readonly #timers: Timers;
  readonly #marks: Marks;
  /** Messages to deliver. */
  readonly #outbox: Outbox;
  /** What is known of messages that can change after they were said. */
  readonly #revisions: Revisions;
  readonly #reminders: Reminders;
  /** Work handed to workers, and the approval questions they raise. */
  readonly #tasks: Tasks;
  /** What a run's tools do. */
  readonly #tools: RunTools;
  /** The run loop. */
  readonly #runner: Runner;
  /** What was heard here where listening is on. */
  readonly #side: SideChat;
  /** Repositories this chat watches: what was opened there, said here (RFC #201). */
  readonly #watch: Watch;
  readonly #workflows: WorkflowChat;
  readonly #mcpWorkflows: McpWorkflowRunner;
  readonly #ci: CiFollowup;
  readonly #ciPush: CiPush;
  readonly #operations: GitHubOperations;
  readonly #operationRunner: OperationRunner;
  readonly #operationChat: OperationChat;
  /** The parts that can ask to be woken. */
  readonly #parts: Wakes[];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#store = new BrainStore(ctx,env.RUN_OUTCOMES);
    this.#operations = new GitHubOperations(this.#store, env);
    this.#operationRunner = new OperationRunner(this.#store,env,this.#operations);
    this.#operationChat = new OperationChat(this.#store, env);
    this.#ciPush = new CiPush(this.#store, env, task => this.delegationLive(task, undefined, true));
    this.#ci = new CiFollowup(this.#store, env);
    this.#side = new SideChat(this.#store);
    this.#watch = new Watch(this.#store, {
      settle: () => this.#holdersOwed(),
      platform: (ids) => this.#platformStands(ids),
      get env() {
        return brain.env;
      },
      enqueue: (idem, sessionId, text, target) => void this.#outbox.enqueue(idem, sessionId, null, text, undefined, undefined, { target, private: true }),
    });
    this.#timers = new Timers(this.#store);
    this.#reminders = new Reminders(this.#store, {
      basis: (runId) => this.#requests.basis(runId),
      carrying: (runId) => this.#requests.continuationOf(runId)?.id,
      isDecider: (principal, source) => this.#isDecider(principal, source),
    });
    this.#marks = new Marks(this.#store, { unmark: (source, event, mark) => unreceived(this.env, source, this.#store.scope(), event, mark) });
    const brain = this;
    this.#revisions = new Revisions(this.#store, {
      isDecider: (principal, source) => this.#isDecider(principal, source),
      canRevisit,
      standingOf: (source, subject) => standingOf(this.env, source, this.#store.scope(), subject),
    });
    this.#tasks = new Tasks(this.#store, this.#revisions, {
      // Read each time, as everywhere else in this class: not the value at construction.
      get env() {
        return brain.env;
      },
      settleHolders: () => this.#holdersOwed(),
      platformStands: (ids, cacheMs) => this.#platformStands(ids, cacheMs),
      aside,
      direct,
      lapsed: (sessionKey, timer) => {
        const session = this.#store.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", sessionKey)[0]?.id;
        if (session) sayLapsed(this.#store, this.#outbox, session, timer);
      },
      pauseItem: (run, timer, change) => this.#tools.pauseFeedback(run, timer, change),
      unbound: (sessionKey, timer) => {
        const session = this.#store.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", sessionKey)[0]?.id;
        if (session) sayOnScope(this.#store, this.#outbox, session, timer, "timerNoScope");
      },
      workerNamed,
      workers,
      firstWorker,
      workerOf: (name) => {
        const worker = workerKnown(name);
        if (!worker) throw new Error(`no worker named "${name}" is known here`);
        return worker;
      },
      registry: () => registry(this.env),
      deciders: (runId) => this.#deciders(runId),
      askedIn: (runId) => this.#reminders.asked(runId),
      isDecider: (principal, source) => this.#isDecider(principal, source),
      canRevisit,
      saysWhoWrites,
      stillIs: (event, principal) => stillIs(this.env, event.source, this.#store.scope(), { person: principal.id, data: event.data ? (JSON.parse(event.data) as Record<string, unknown>) : {} }),
      writes: (event, principal, repo) => writes(this.env, event.source, this.#store.scope(), { person: principal.id, data: event.data ? (JSON.parse(event.data) as Record<string, unknown>) : {} }, repo),
      standingOf: (source, subject) => standingOf(this.env, source, this.#store.scope(), subject),
      enqueue: (...args) => this.#outbox.enqueue(...args),
      amend: (target, receipt, ask, outcome) => amend(this.env, target, receipt, ask, outcome),
      over: (guards) => this.#requests.over(guards),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      wakeBy: (at) => this.#wakeBy(at),
      // The same count the run loop adds its own calls to, written at once.
      spend: (tokens) => this.#runner.spend(tokens),
      charged: call => this.#runner.charged(call),
    });
    this.#workflows = new WorkflowChat(this.env, ctx.storage, this.#store, {
      verified: e => this.#isDecider(JSON.parse(e.principal), e.source) && this.#revisions.stillStands(e),
      enqueue: (key,source,text) => {
        const session = this.#store.rows<{id:string}>("SELECT id FROM sessions WHERE session_key=? ORDER BY rowid DESC LIMIT 1",source.session)[0];
        if (!session) throw Error("Missing workflow session");
        const normalized = settled(source.scope, source.session, JSON.parse(source.target));
        this.#outbox.enqueue(key,session.id,null,text,undefined,undefined,{target:normalized ? JSON.stringify(normalized) : source.target,authored:!key.startsWith("workflow-notice:")});
      },
      stillShown: async (event, subject, text) => await deliveredReplyText(this.env,this.#store.scope(),{data:JSON.parse(event.data ?? "{}")},subject,text) === text,
      revisit: async e => {
        const data = JSON.parse(e.data ?? "{}");
        const revision = await currentRevisionFeishu(this.env, this.#store.scope(), { data }, "feishu:message:" + data.message_id);
        return typeof revision === "object" && !revision.edited && this.#revisions.stillStands(e);
      },
      send: (idem, e, text) => {
        const session = this.#store.rows<{id:string; run_id:string | null}>("SELECT s.id,i.run_id FROM sessions s JOIN inbox i ON i.session_key=s.session_key WHERE i.id=?", e.id)[0];
        if (!session || !e.reply_to) throw Error("Missing workflow conversation");
        this.#outbox.enqueue(idem, session.id, session.run_id, text, undefined, undefined, { target: e.reply_to });
      },
    });
    this.#mcpWorkflows = new McpWorkflowRunner(this.env, this.#store, {
      source: (e) => this.#workflows.sourceOf(e),
      enqueue: (key, source, text) => {
        const session = this.#store.rows<{ id: string }>(
          "SELECT id FROM sessions WHERE session_key=? ORDER BY rowid DESC LIMIT 1",
          source.session,
        )[0];
        if (!session) throw Error("Missing workflow session");
        const normalized = settled(source.scope, source.session, JSON.parse(source.target));
        this.#outbox.enqueue(key, session.id, null, text, undefined, undefined, {
          target: normalized ? JSON.stringify(normalized) : source.target,
          authored: true,
        });
      },
      send: (idem, e, text) => {
        const session = this.#store.rows<{ id: string; run_id: string | null }>(
          "SELECT s.id,i.run_id FROM sessions s JOIN inbox i ON i.session_key=s.session_key WHERE i.id=?",
          e.id,
        )[0];
        if (!session || !e.reply_to) throw Error("Missing workflow conversation");
        this.#outbox.enqueue(idem, session.id, session.run_id, text, undefined, undefined, { target: e.reply_to });
      },
      wake: (at) => this.#wakeBy(at),
    });
    this.#runner = new Runner(this.#store, {
      control: new BudgetControl(this.#store, {
        env: this.env, stands: e => this.#revisions.stillStands(e), watches: async e => [...await this.#watch.controls(e), ...await this.#workflows.stopTargets(e)],
        cancelTask: (s, id) => this.#tasks.cancel(s, id),
      }),
      budgetWait: limits => registry(this.env).budgetWait(this.#store.scope().tenant, scopeName(this.#store.scope()), limits),
      // Read each time: not the value at construction.
      get env() {
        return brain.env;
      },
      outside: this.#outside,
      listening: () => this.#side.listening(),
      isDecider: (principal, source) => this.#isDecider(principal, source),
      stillStands: (event) => this.#revisions.stillStands(event),
      // (Through the chat connector a person was verified in: only Feishu's chats are places several people talk here.)
      settleHolders: () => this.#holdersOwed(),
      standsFor: async (connector, origin, person) => (connector === "feishu" && origin.app_id && origin.tenant_key ? standsInChat(this.env, origin.app_id, this.#store.scope().id, person, origin.tenant_key) : "unknown"),
      reminders: this.#reminders,
      toolsOf,
      toolsOn: (connector: string) => toolsOn(this.env, connector),
      wanted: (source, kind) => wanted(this.env, source, kind),
      guidance,
      shows: (target) => shows(this.#store.scope(), target),
      workers,
      leftToGoOnFrom: (runId, sessionKey) => this.#tasks.leftToGoOnFrom(runId, sessionKey),
      workStands: (work) => this.#workStands(work),
      registry: () => registry(this.env),
      respond,
      quoted: (connector, event) => quoted(this.env, connector, this.#store.scope(), event),
      pictures: (connector, event, refs) => pictures(this.env, connector, this.#store.scope(), event, refs),
      // Built after this part: read when they are used.
      get requests() {
        return brain.#requests;
      },
      get outbox() {
        return brain.#outbox;
      },
      get tools() {
        return brain.#tools;
      },
    });
    this.#tools = new RunTools(this.#store, {
      timerIndexChanged: () => this.#listed(),
      workflow: async (event, call, words) => {
        if (words.operation === "list" && workflowOntologyActive(this.env)) {
          const base = (await this.#workflows.use(event, call, words)) as Record<string, unknown>;
          const source = this.#workflows.sourceOf(event);
          const mcpList = source ? this.#mcpWorkflows.listForPlace(source.actor.place) : [];
          if (mcpList.length > 0) {
            const existing = Array.isArray(base.workflows) ? base.workflows : [];
            return { ...base, workflows: [...existing, ...mcpList] };
          }
          return base;
        }
        if (this.#mcpWorkflows.handles(event, words)) {
          return this.#mcpWorkflows.use(event, call, words);
        }
        return this.#workflows.use(event, call, words);
      },
      // Read each time: not the value at construction.
      get env() {
        return brain.env;
      },
      setterWatchKinds: (setter, repoId) => this.#watch.setters.kinds(setter, repoId),
      setterWatch: (spec, version, source, marks) => this.#watch.setters.set(spec, version, source, marks),
      cancelSetterWatch: (setter, repoId) => this.#watch.setters.cancel(setter, repoId),
      watchList: (name, dest) => this.#watch.list(name, dest),
      settleHolders: () => this.#holdersOwed(),
      platformStands: (ids, cacheMs) => this.#platformStands(ids, cacheMs),
      settleSending: (request) => this.settleSending(request),
      noticeShowable: async (id) => {
        const pending = confirmPending(this.#store, `reminder_confirm:${id}`);
        return pending ? Boolean(await this.#showableItem(pending)) : false;
      },
      outside: this.#outside,
      actingFor: (runId) => this.#runner.actingFor(runId),
      mayUse: (runId, name) => this.#runner.mayUse(runId, name),
      following: (runId) => this.#runner.following(runId),
      reminders: this.#reminders,
      history: new History(this.#store, { stillStands: (event) => this.#revisions.stillStands(event) }),
      instructionEditors: (runId) => this.#instructionEditors(runId),
      soleAsker: (runId) => this.#runner.soleAsker(runId),
      scopeAsker: (runId) => this.#runner.scopeAsker(runId),
      charged: (call) => this.#runner.charged(call),
      sideChat: this.#side,
      toolsOf,
      toolsOn: (connector: string) => toolsOn(this.env, connector),
      direct,
      workers,
      workStands: (work) => this.#workStands(work),
      // Built after this part: read when they are used.
      get requests() {
        return brain.#requests;
      },
      get outbox() {
        return brain.#outbox;
      },
      get tasks() {
        return brain.#tasks;
      },
    });
    this.#outbox = new Outbox(this.#store, {
      publicAuthorizationEnabled: () => publicAuthEnabled(this.env),
      deliver: async (target, message) => {
        if (message.idem.startsWith("public-auth:")) {
          const card = await this.#requests.publicAuth.delivery(message.idem.slice(12),target);
          if (!card) throw new DeliveryVoid("public authorization entry closed");
          return deliver(this.env,this.#store.scope(),target,{...message, publicAuthorization:card});
        }
        const send = () => deliver(this.env, this.#store.scope(), target, message);
        return /^workflow-(preview|guidance):/.test(message.idem)
          ? this.#workflows.deliver(message.idem, JSON.stringify(target), message.text, send) : send();
      },
      sawOutside: (runId) => this.#runner.sawOutside(runId),
      questionsEnded: () => this.#tasks.questionsEnded(),
      actedFor: (runId) => this.#runner.actingFor(runId)?.person,
      showClosed: (ask) => this.#tasks.showClosed(ask),
      watchGate: async (row, window) => {
        if (row.idem.startsWith("workflow-grant:")) return teamWorkflowsEnabled(this.env) && this.#workflows.recovery.deliverable(row.idem) && (!row.uncertain || (window && Date.now()-row.created_at < window)) ? "send" : "void";
        if (row.idem.startsWith("workflow:")) return await this.#workflows.runtime.outputStands(row.idem,row.target) && (!row.uncertain || (window && Date.now()-row.created_at<window)) ? "send" : "void";
        if (!/^workflow-(preview|guidance):/.test(row.idem)) return this.#watch.gate(row, window);
        if (row.uncertain && (!window || Date.now() - row.created_at >= window)) return "void";
        const gate = await this.#workflows.gate(row);
        return typeof gate === "object" ? gate : gate ? "send" : "void";
      },
      githubOperationVisible: (id) => this.#operationVisible(id),
      watchSent: (row, receipt) => this.#watch.sent(row, receipt),
      noticeSent: (idem, subject, at) => {
        if (idem.startsWith("workflow-grant:")) return this.#workflows.recovery.delivered(idem);
        if (idem.startsWith("workflow:")) return this.#workflows.runtime.delivered(idem);
        return confirmDelivered(this.#store, idem, subject, at);
      },
      confirmGate: (idem) => this.#confirmGate(idem),
      reviewReceipt: (key) => key.startsWith("pr_review_batch:")
        ? import("./review-result").then(({ reviewResult }) => reviewResult(this.env, this.#store, key.slice("pr_review_batch:".length), {
            charged: call => this.#runner.charged(call), request: task => this.#tasks.requestsHoldNow(task), worker: workerKnown,
          }))
        : reviewReceiptText(this.env, this.#store, key),
      noticeRedacted: (idem) => confirmRedact(this.#store, idem),
      noticeEnded: (idem, how) => confirmUndeliverable(this.#store, idem, how),
      watchFailed: (row, how) => this.#watch.failed(row, how),
      // Built after this part: read when it is used.
      get requests() {
        return brain.#requests;
      },
    });
    this.#requests = new Requests(this.#store, {
      settleHolders: () => this.#holdersOwed(),
      platformStands: (ids) => this.#platformStands(ids),
      standsFor: async (connector, origin, person) => (connector === "feishu" && origin.app_id && origin.tenant_key ? standsInChat(this.env, origin.app_id, this.#store.scope().id, person, origin.tenant_key) : "unknown"),
      // Read each time, as everywhere else in this class: not the value at construction.
      get env() {
        return brain.env;
      },
      outside: this.#outside,
      wakeBy: (at) => this.#wakeBy(at),
      append: (sessionId, runId, item, outside) => this.#runner.append(sessionId, runId, item, outside),
      actingFor: (runId) => this.#runner.actingFor(runId),
      actingOn: (events, kept, anchors) => this.#runner.actingOn(events, kept, anchors),
      enqueueMessage: (...args) => this.#outbox.enqueue(...args),
      notice: (which, sessionId) => this.#outbox.notice(which, sessionId),
      noticeIs: (which, text) => this.#outbox.noticeIs(which, text),
      direct,
      aside,
      handsTo: (connector, tool) => toolsOf(connector).find((each) => each.name === tool)?.hands_to,
      closeInvitation: (target, receipt, interaction, how) => closeInvitation(this.env, target, receipt, interaction, how),
      unshown: (interaction) => unshown(this.env, interaction),
      waitUntil: (promise) => this.ctx.waitUntil(promise),
      // (A hand-over's is its worker's look at it, for the person it was kept for, on the messages it was made in.)
      prepareAgain: async (record, acting, basis) => {
        if (record.tool !== HAND_OVER) return undefined;
        const session = this.#store.rows<{ session_key: string }>("SELECT session_key FROM sessions WHERE id = ?", record.session_id)[0];
        if (!session) return undefined;
        const actor = { person: acting.person, connector: acting.connector, origin: acting.origin, ...(acting.shared ? { shared: true as const } : {}), said: acting.said.flatMap((each, at) => (basis[at] ? [{ ref: basis[at].id, text: each.text }] : [])), recent: [], pointed: (await this.#tools.pointedOf(basis)).flatMap((each) => (basis[each.from] ? [{ ref: basis[each.from]!.id, text: each.text }] : [])), anchors: acting.anchors ?? [] , basis: record.id, ...(Object.keys(pinsOf(this.#store, record.id)).length ? { pins: pinsOf(this.#store, record.id) } : {}) };
        const prepared = await this.#tasks.prepareAgain(session.session_key, { key: record.id, args: JSON.parse(record.args) as Record<string, unknown> }, actor);
        if (prepared === undefined || prepared instanceof Error) return undefined;
        return prepared.kind === "waiting" ? { waits: (prepared.waiting as { subject: string }).subject } : { goes: true };
      },
    });
    this.#parts = [this.#workflows.runtime, this.#mcpWorkflows, this.#timers, this.#requests, this.#outbox, this.#tasks, this.#marks, this.#side, this.#watch, this.#ci, this.#operationChat, this.#operations, this.#operationRunner];
    migrate(ctx.storage);
    const scope = ctx.id.name?.split(":");
    if (scope && (scope[1] === "user" || scope[1] === "chat") && directoryPilot(env,scope[0]))
      this.#directory = new BrainChannelDirectory(this.#store,worksMode(env,scope[0])!=="off");
    else BrainChannelDirectory.disable(this.#store);
    // If an invocation died between committing work and scheduling the wake-up for it, nothing else
    // would ever schedule it. Any activation of this object repairs that.
    void ctx.blockConcurrencyWhile(async () => {
      if ((await ctx.storage.getAlarm()) === null) await this.#rearm();
    });
  }

  // ------------------------------------------------------------------ inbox

  /**
   * Accepts an event. The insert is the acknowledgement: once this returns, the event will be
   * handled even if everything else fails. A repeat of the same (source, source_id) is ignored.
   */
  /**
   * Says to the registry that this scope is there, so that an operator can ask which scopes there
   * are. Each time it wakes (which it does for anything that has come to it, and for a timer of
   * its own), once an hour at most. That it has been told is written down only once the registry
   * has said so: one that is interrupted in between is told again at the next waking. Where the
   * registry cannot be told, it is tried again no sooner than a minute later. Beside whatever else
   * is done, and never in its way.
   */
  #publishingTimers = false;
  async #publishTimers(scope:string) {
    const pending = this.#store.rows<{key:string;value:string}>(
      "SELECT key,value FROM meta WHERE key >= 'timer_index_pending:' AND key < 'timer_index_pending;' LIMIT 64",
    );
    if (pending.length) {
      const retry = Date.now()+60_000;
      this.#store.setMeta("timer_index_retry",String(retry));
      // Persist the wake before crossing the Registry RPC boundary.
      await this.#wakeBy(retry);
      try {
        await registry(this.env).indexConsoleTimers(scope,pending.map(row=>row.value));
      } catch {
        return;
      }
      for (const row of pending) this.#store.sql.exec("DELETE FROM meta WHERE key=?",row.key);
    }
    if (this.#store.rows("SELECT 1 FROM meta WHERE key >= 'timer_index_pending:' AND key < 'timer_index_pending;' LIMIT 1").length) {
      const next = Date.now()+1000;
      this.#store.setMeta("timer_index_retry",String(next));
      await this.#wakeBy(next);
    } else this.#store.sql.exec("DELETE FROM meta WHERE key='timer_index_retry'");
  }

  #listed(): void {
    // Whatever goes wrong in this, also in getting ready to ask, the waking it stands beside goes on as if this were not here.
    try {
      const scope = this.ctx.id.name;
      const retry = Number(this.#store.meta("timer_index_retry"));
      if (scope && retry > 0 && retry <= Date.now() && !this.#publishingTimers) {
        this.#publishingTimers = true;
        this.ctx.waitUntil(this.#publishTimers(scope).finally(() => { this.#publishingTimers = false; }));
      }
      const now = Date.now();
      // (Woken without a name to say: nothing to tell.)
      const name = this.ctx.id.name;
      if (!name || now - Number(this.#store.meta("listed_at") ?? 0) < LISTED_EVERY_MS || now - Number(this.#store.meta("listed_tried") ?? 0) < LISTED_RETRY_MS) return;
      this.#store.setMeta("listed_tried", String(now));
      this.ctx.waitUntil(
        registry(this.env)
          .noteScope(name)
          .then(() => this.#store.setMeta("listed_at", String(now)))
          .catch(() => undefined),
      );
    } catch {
      // Not told this time.
    }
  }

  async githubPrepareOperation(r: OperationRequest, authUntil?: number) {
    if (authUntil !== undefined && Date.now() >= authUntil) return false;
    if (!await this.#operations.open(r)) return false;
    const row = this.#operations.row(r.id);
    if (!await this.env.BRAIN.getByName(r.origin.brain).githubShowOperation(r,row.expires,authUntil)) {
      if (r.origin.task) await this.#operations.withdrawIfTaskStopped(r.id);
      return false;
    }
    this.#operationRunner.track(r);
    if (r.installation) await this.#operations.askGithub(r.id);
    await this.#wakeBy(Date.now());
    return true;
  }

  taskTurnStopped(task: string): boolean { return this.#store.stops.fenced("task",task); }

  /** The repository owns the approval. Its originating Brain owns the stop fence. */
  async withdrawStoppedWorkerOperation(id: string) {
    const withdrawn = await this.#operations.withdrawIfTaskStopped(id);
    if (withdrawn) await this.#wakeBy(Date.now());
    return withdrawn;
  }

  #workerOperations(task: string) {
    return this.#store.rows<{id:string;repo:string}>(`SELECT id,json_extract(proposal,'$.repo') AS repo
      FROM github_operation_origins WHERE expires>? AND json_extract(proposal,'$.origin.task')=?`,Date.now(),task);
  }

  #closeStoppedQuestions(task: string) {
    this.#tasks.withdrawStoppedQuestion(task);
    for (const {id} of this.#workerOperations(task)) {
      this.#store.sql.exec("INSERT OR IGNORE INTO github_operation_chat_closed(request) VALUES(?)",id);
      this.#store.sql.exec("UPDATE github_operation_chats SET reminded=1 WHERE id=?",id);
      for (const card of [id,id+":again"]) {
        this.#store.turns?.link("outbox",card,this.#store.turns.from("task",task));
        this.#store.sql.exec("UPDATE outbox SET closed=? WHERE idem=? AND ask IS NOT NULL AND closed IS NULL",
          JSON.stringify({state:"withdrawn",reason:"turn_stopped"}),card);
        this.#tasks.showClosed(card);
      }
    }
  }

  async githubOperationPhase(id: string): Promise<string> {
    const row = this.#operations.row(id);
    if (!row) return "unknown";
    return row.expires <= Date.now() && ["pending","approved"].includes(row.phase) ? "expired" : row.phase;
  }

  async githubWordsPending(id:string):Promise<boolean>{
    return this.#store.rows("SELECT 1 FROM github_operation_word_delivery WHERE request=? AND unthreaded>=0 LIMIT 1",id).length>0;
  }

  async githubBasisStands(r: OperationRequest, winner?: OperationDecision): Promise<boolean> {
    if (r.op.kind === "review" && r.op.body) {
      const sources = r.origin.run ? JSON.parse(this.#store.meta("sources:"+r.origin.run) ?? "[]") : [];
      const visible = !!r.origin.run && reviewSourcesVisible(r.repo,sources);
      this.ctx.waitUntil(shadow(() => observeDisclosure(r, sources, visible)));
      if (!visible) return false;
    }
    const stopped = () => this.#store.stops.fenced("run",r.origin.run) || this.#store.stops.fenced("task",r.origin.task);
    return !stopped() && await this.#operationChat.stands(r,winner) && !stopped();
  }

  async #operationVisible(id:string) {
    const origin=this.#store.rows<{proposal:string;expires:number}>("SELECT proposal,expires FROM github_operation_origins WHERE id=?",id)[0];
    return !!origin && origin.expires>Date.now() && await operationPlaceStands(this.env,JSON.parse(origin.proposal));
  }

  /** The worker cannot nominate a speaker, conversation or PR discussion as approval authority. */
  async githubSignedOrigin(task: string) {
    const t = this.#store.rows<{ run: string; session: string; person: string; target: string }>(
      "SELECT tr.run_id AS run,t.session_key AS session,t.requested_by AS person,w.target FROM tasks t JOIN task_run tr ON tr.task_id=t.id JOIN task_where w ON w.task_id=t.id WHERE t.id=? AND t.status IN ('running','needs_input','dispatching') AND NOT EXISTS (SELECT 1 FROM task_delegation d WHERE d.task_id=t.id)",
      task,
    )[0];
    if (!t?.person || !(await this.delegationLive(task, undefined, true))) return null;
    const rows = this.#store.rows<InboxRow>(
      "SELECT * FROM inbox WHERE run_id=? AND kind='message' ORDER BY id",
      t.run,
    );
    if (
      !rows.length ||
      rows.length > 50 ||
      rows.some(
        (i) =>
          i.source !== "feishu" ||
          i.session_key !== t.session ||
          JSON.parse(i.principal).id !== t.person ||
          !i.data ||
          !i.reply_to,
      )
    )
      return null;
    const { app_id: app, tenant_key: org } = JSON.parse(rows[0]!.data!).origin ?? {};
    if (!app || !org || !rows.some((i) => i.reply_to === t.target)) return null;
    return {
      run: t.run,
      session: t.session,
      person: t.person,
      app: String(app),
      org: String(org),
      brain: this.#store.scopeName(),
      target: JSON.parse(t.target) as Target,
      basis: rows.map((i) => "feishu:message:" + i.source_id),
      task,
    };
  }

  /** A sandbox has no Feishu address or OAuth card of its own. Keep the wait on its original human request. */
  async githubWaitSigned(draft: OperationAuth): Promise<boolean> {
    if (draft.asked.kind !== "signed" || !draft.origin.task || !draft.origin.run) return false;
    const origin = await this.githubSignedOrigin(draft.origin.task);
    if (!origin || JSON.stringify({ ...origin, call: draft.id }) !== JSON.stringify(draft.origin))
      return false;
    const existing = this.#requests.record(draft.id);
    if (existing) return existing.status === "waiting" || existing.status === "resuming";
    const run = this.#store.rows<RunRow>("SELECT * FROM runs WHERE id=?", origin.run)[0];
    const basis = this.#requests.basis(origin.run);
    const acting = this.#runner.actingFor(origin.run);
    if (
      !run ||
      !acting ||
      acting.connector !== "feishu" ||
      acting.person !== origin.person ||
      !basis.length
    )
      return false;
    const invitation = await operationInvitation(
      this.env,
      this.#store.scope(),
      draft,
      acting.said.map((s) => s.text).join(" "),
    );
    if (!("waiting" in invitation)) return false;
    if (!this.#requests.record(draft.id))
      this.#requests.wait(
        run,
        {
          connector: acting.connector,
          origin: acting.origin,
          person: acting.person,
          events: { said: basis.map((i) => i.id), recent: [] },
        },
        draft.id,
        "github_api",
        invitation.waiting,
        undefined,
        basis,
      );
    await this.#wakeBy(Date.now());
    return true;
  }

  async githubSignedResult(id: string): Promise<OperationReceipt | null> {
    const job = this.#store.rows<{ result: string | null }>(
      "SELECT j.result FROM github_operation_jobs j JOIN github_operations o USING(id) WHERE j.id=? AND json_extract(o.proposal,'$.op.kind')='signed'",
      id,
    )[0];
    return job?.result ? JSON.parse(job.result) : null;
  }

  async githubRequestOrigin(run:string,session:string,person:string,app:string,org:string,ids:string[]) {
    if(!ids.length || ids.length>50 || !this.#store.rows("SELECT 1 FROM runs r JOIN sessions s ON r.session_id=s.id WHERE r.id=? AND s.session_key=? AND r.status='running'",run,session).length)return null;
    const rows=this.#store.rows<InboxRow>("SELECT * FROM inbox WHERE run_id=? AND kind='message' ORDER BY id",run);
    if(rows.some(i=>i.source!=="feishu" || JSON.parse(i.principal).id!==person))return null;
    const source=ids.map(id=>rows.find(i=>i.source_id===id));
    if(source.some(i=>!i?.reply_to || !i.data || JSON.parse(i.data).origin?.app_id!==app || JSON.parse(i.data).origin?.tenant_key!==org))return null;
    return {target:JSON.parse(source.at(-1)!.reply_to!) as Target,basis:ids.map(id=>"feishu:message:"+id)};
  }

  async githubOperationHeld(id:string,nonce:string): Promise<HeldOperation|null> { return this.#operationRunner.held(id,nonce); }

  async githubOperationQuestionWaiting(r: OperationRequest) {
    const origin = this.#store.rows<{proposal:string}>("SELECT proposal FROM github_operation_origins WHERE id=?", r.id)[0];
    if (origin?.proposal !== JSON.stringify(r) || r.origin.brain !== this.#store.scopeName()) return;
    if (this.#store.stops.fenced("run", r.origin.run) || this.#store.stops.fenced("task", r.origin.task)) return;
    const visible = await operationPlaceStands(this.env, r).catch(() => false);
    this.#sayFixed(r.id + ":question-wait", r.origin.target, visible
      ? "暂时连不上 GitHub，没法确认你的回复。我会在期限内再试。"
      : "上一个操作还在等确认，我会在期限内再试。");
    await this.#wakeBy(Date.now());
  }

  async githubOperationOutcome(r:OperationRequest,result:OperationReceipt,claimed = true) {
    if(r.origin.brain!==this.#store.scopeName())return;
    try {
      await this.#workflows.runtime.effects.operation(r,result);
    } catch {
      this.#store.log("workflow_operation_receipt_unavailable",{});
    }
    const visible=await operationPlaceStands(this.env,r);
    const detail=result.state==="done"?"操作已完成":result.state==="reached"?"目标状态已达成，归属未确认":result.state==="refused"?"操作未执行":"操作结果未知";
    const text=visible?[r.repo+(r.number ? " #"+r.number : ""),detail,result.needsNewApproval ? "无法核实原 GitHub 确认问题，请重新发起请求并确认。" : "",result.status?"GitHub HTTP "+result.status:"",r.op.kind==="merge" && result.state==="done"?"合并无法撤销。":"",result.oid??"",result.signature ? "GitHub 签名核验："+result.signature : "",result.reviewId?"review #"+result.reviewId:""].filter(Boolean).join(" · "):"GitHub 操作已处理，当前对话无法核对详情。";
    // A stop withdraws unclaimed work. A claimed provider operation can still finish,
    // and its actual receipt belongs at the original destination even after the stop.
    if (!claimed && result.state === "refused" && r.origin.task && this.taskTurnStopped(r.origin.task)) return;
    const notice = visible && result.throttleEnded ? " · GitHub 持续限流，已停止重试。若仍需执行，请重新发起确认。" : "";
    this.#sayFixed(r.id+":result",r.origin.target,text + notice);
    await this.#wakeBy(Date.now());
  }

  async githubShowOperation(r: OperationRequest, expires: number, authUntil?: number): Promise<boolean> {
    if (!await this.githubBasisStands(r) || !await operationPlaceStands(this.env,r) || (authUntil !== undefined && Date.now() >= authUntil)) return false;
    if (r.origin.task && this.taskTurnStopped(r.origin.task)) return false;
    this.#store.sql.exec("INSERT OR IGNORE INTO github_operation_origins(id,proposal,expires) VALUES (?,?,?)",r.id,JSON.stringify(r),expires);
    const shown = !r.personal || this.#operationChat.register(r,expires);
    if (shown) await this.#wakeBy(Date.now());
    return shown;
  }

  githubLowHolds(condition: string) { return lowHolds(this.#store, this.env, condition); }

  async githubChatInput(input: VerifiedChatInput): Promise<string> {
    if (githubWriteMode(this.env) === "github-write") {
      const id = lowReply(this.#store, input);
      if (id) {
        await this.#requests.conditionReported("feishu", id, input.event);
        return "filed";
      }
    }
    const result = await this.#operationChat.input(input);
    if (result !== "unrelated") await this.#wakeBy(Date.now());
    return result;
  }

  async githubOperationDecision(input: OperationAnswer): Promise<string> {
    if (await this.withdrawStoppedWorkerOperation(input.id)) return "closed";
    const result = input.button ? await this.#operations.chat(input) : this.#operations.fileWords(input);
    if (result === "approved" || result === "filed") await this.#wakeBy(Date.now());
    return result;
  }

  async githubWordOutcome(request:string,event:string,result:string) {
    await this.#operationChat.outcome(request,event,result,e => this.ingest(e));
    await this.#wakeBy(Date.now());
  }

  async githubOperationComment(repo: number, number: number, installation: string, action: string, c: CiComment, author: boolean) {
    await this.#operations.comment(repo,number,installation,action,c,author);
    if (this.#operationRunner.nextWakeAt() !== null) await this.#wakeBy(Date.now());
  }

  async ciEnabled(id:number) {
    if(this.#ci.start(id,Date.now()))await this.#wakeBy(Date.now());
  }

  async ciStopped(id:number,number:number) { return stopped(this.#store,id,number); }

  async ciStatus(repo:number,epoch:string,number:number,head:string) {
    return this.#store.rows<{state:string}>("SELECT state FROM ci_rounds WHERE repo_id=? AND epoch=? AND number=? AND head=?",repo,epoch,number,head)[0]?.state ?? null;
  }

  async ciChatVeto(id:string,words:string,message:string) {
    const accepted=await this.#ciPush.chatVeto(id,words,message);
    if(accepted)await this.#wakeBy(Date.now());
    return accepted;
  }

  async ciPushComment(repoId:number,number:number,action:string,comment:CiComment,author:boolean) {
    this.#ciPush.comment(repoId,number,action,comment,author);
    if(await keepCiControl(this.#store,repoId,number,action,comment,author)) await this.#wakeBy(Date.now());
  }

  async ciPush(task:string,request:string,target:CiTask,patch:CiPatch,phase?: "prepare" | "claim") {
    return this.#ciPush.hold(task,request,target,patch,phase);
  }

  async ciEvent(signal: CiSignal) {
    const result = this.#ci.receive(signal,Date.now());
    if (result.accepted && !result.duplicate) await this.#wakeBy(Date.now());
    return result;
  }

  async ciPullChanged(repoId: number, number: number, head: string | null, ready: boolean) {
    this.#ciPush.voidPull(repoId,number,head);
    this.#ci.pull(repoId,number,head,ready,Date.now());
    await this.#wakeBy(Date.now());
  }

  async ingest(event: InboundEvent): Promise<{ accepted: true; duplicate: boolean }> {
    if (!event.source || !event.source_id || !event.kind || !event.session_key) throw new Error("event is missing a required field");
    // Larger than the longest comment any connector passes on, so a reply is stored whole: what it
    // says about an open question is read from the stored text, and a cut-off refusal would be lost.
    if ((event.text?.length ?? 0) > 300_000) throw new Error("event text is too long");
    // Which optional tools of plugged-in connectors are for whoever caused this: said by those
    // connectors now, and by nobody else. Whatever the event's own connector wrote there is dropped.
    if (event.data && "offered" in event.data) event = { ...event, data: Object.fromEntries(Object.entries(event.data).filter(([key]) => key !== "offered")) };
    const offered = event.kind === "message" ? await offeredFor(this.env, event) : [];
    if (offered.length > 0) event = { ...event, data: { ...event.data, offered } };
    // Words to stop recording are taken up as those words alone: kept as consumed with the message itself, so
    // that whatever reads what people said around a question, in either order, leaves them out (see
    // Revisions.reconcile).
    if (this.#stopWords(event)) event = { ...event, data: { ...event.data, consumed: "listening" } };
    // In a chat with threads, a reply that names an open question's code belongs with that
    // question, wherever in the chat it was typed. The connector says when this applies.
    // A message written in reply to one of the agent's questions answers that question.
    if (event.kind === "message" && typeof event.data?.replies_to === "string" && event.data.question === undefined) {
      const asked = this.#store.rows<{ idem: string }>("SELECT idem FROM outbox WHERE ask IS NOT NULL AND json_extract(receipt, '$.subject') = ?", event.data.replies_to)[0];
      if (asked) event = { ...event, data: { ...event.data, question: asked.idem } };
    }
    // A press on a card shown somewhere else than it was asked (the asker's own chat): taken only as a press on the very
    // card that was sent from here, for a question still open, by its id and its code, in the conversation it was asked
    // in. Anything else is nothing: not kept, and nothing wakes for it. And it is no word about where this conversation
    // is: it does not move where answers here go, nor where the run that takes it up says things.
    if (event.kind === "message" && event.data?.card === true && event.data.away === true) {
      const question = typeof event.data.question === "string" ? event.data.question : "";
      const open = this.#store.rows<{ session_key: string; code: string | null }>("SELECT t.session_key, json_extract(t.pending, '$.code') AS code FROM tasks t JOIN outbox o ON o.idem = json_extract(t.pending, '$.ask') WHERE t.status = 'needs_input' AND json_extract(t.pending, '$.ask') = ? AND o.status = 'sent' AND o.ask IS NOT NULL", question)[0];
      const code = /([A-Z0-9]{4})$/.exec(event.text ?? "")?.[1];
      if (!open || open.session_key !== event.session_key || !code || open.code !== code) return { accepted: true, duplicate: false };
      event = { ...event, reply_to: undefined };
    }
    if (event.kind === "message" && event.data?.route_by_code === true && event.text) {
      const pressed = typeof event.data.question === "string" ? event.data.question : undefined;
      const sessions = new Set(
        this.#store.rows<{ session_key: string; code: string | null; ask: string | null }>(
          "SELECT session_key, json_extract(pending, '$.code') AS code, json_extract(pending, '$.ask') AS ask FROM tasks WHERE status = 'needs_input' AND pending IS NOT NULL",
        )
          // A button names its question exactly; typed words name it by its code.
          .filter(({ code, ask }) => (pressed ? ask === pressed : code && quotes(event.text ?? "", code)))
          .map(({ session_key }) => session_key),
      );
      // Typed words that name an open question are marked as such, so that they are taken up
      // apart from the person's ordinary requests. Only that: they are not thereby an answer to
      // the question, which is still judged from what they say.
      if (!pressed && sessions.size > 0) event = { ...event, data: { ...event.data, about_question: true } };
      // Its answer goes where the question was asked, not to wherever the reply came from. Where it
      // did come from is kept: what the same person says there next still bears on it.
      // Not into or out of someone's private conversation: what is said there stays there, and what
      // is said elsewhere is not written into it.
      const crosses = isPrivateSession(event.session_key) || [...sessions].some(isPrivateSession);
      if (sessions.size === 1 && !sessions.has(event.session_key) && !crosses) {
        event = { ...event, session_key: [...sessions][0], reply_to: undefined, data: { ...event.data, routed_from: event.session_key } };
      }
    }
    const subject = event.data?.subject;
    if (typeof subject === "string") this.#revisions.revise(subject, Number(event.data?.revision ?? 0), false, String(event.data?.holder ?? ""));
    if (event.kind === "message" && typeof event.data?.question === "string" && this.#store.stops.fenced("outbox", event.data.question))
      return { accepted:true, duplicate:false };
    const inserted = this.#directory ? this.#store.transaction(()=>{
      if (!this.#store.insertEvent(event)) return false;
      const row = this.#store.rows<InboxRow>("SELECT id,kind,source,session_key,principal,data,reply_to,received_at FROM inbox WHERE source=? AND source_id=?",event.source,event.source_id)[0];
      this.#directory!.observe(row);
      return true;
    }) : this.#store.insertEvent(event);
    // The fixed words about listening, from a member here: taken at once and without the model, and
    // done with as they are taken, so that no run takes them up (see #listeningSaid).
    const command = inserted ? this.#listeningCommandIn(event) : undefined;
    if (command) {
      this.#store.sql.exec("UPDATE inbox SET status = 'done' WHERE source = ? AND source_id = ? AND status = 'pending'", event.source, event.source_id);
      await this.#listeningSaid(command, event);
    }
    // A person who addressed the agent is shown at once, on their own message, that it arrived.
    // Only that: nothing waits for it, nothing depends on it, and it is not a message.
    const principal = event.principal;
    if (inserted && event.kind === "message" && principal.kind === "human" && principal.explicit) {
      const at = Date.now();
      // Wanted only while it still says something: soon, and before the message has been dealt with.
      const wanted = () => Date.now() - at < 15_000 && this.#store.rows("SELECT 1 FROM inbox WHERE source = ? AND source_id = ? AND status IN ('pending', 'claimed')", event.source, event.source_id).length > 0;
      this.ctx.waitUntil(
        received(this.env, event.source, this.#store.scope(), { source_id: event.source_id, data: event.data, reply_to: event.reply_to, wanted }).then(async (mark) => {
          if (!mark) return;
          this.#store.log("received_shown", { ms: Date.now() - at });
          // Kept with the message, to take off once it has been dealt with: at once if it already has.
          if (this.#marks.keep(event.source, event.source_id, mark)) await this.#wakeBy(Date.now());
        }),
      );
    }
    // Someone who writes while a request of theirs waits may be saying that the wait is over
    // ("done"). That is not taken from their words: the condition's owner is asked again.
    if (inserted && event.kind === "message") {
      // Their own requests, that is: what someone else says in a shared conversation is no reason to ask about them.
      // One kept before its person was recorded counts as theirs only in a private conversation.
      for (const waiting of this.#store.rows<Continuation>("SELECT c.* FROM continuations c JOIN sessions s ON s.id = c.session_id WHERE c.status = 'waiting' AND s.session_key = ? AND (c.person = ? OR (? = 1 AND c.person IS NULL))", event.session_key, event.principal.id, isPrivateSession(event.session_key) ? 1 : 0)) this.#requests.hint(waiting, `said:${event.source}:${event.source_id}`);
    }
    // Also on a duplicate: the first delivery may have been stored without its wake-up being scheduled.
    // Not for one that was dropped as it was taken in (see InboundEvent.supersedes): there is nothing of it to wake up for.
    // Someone's words while the run here waits only for the day's budget: it is looked at again now (a limit may have
    // been raised), and they are not left until tomorrow behind it.
    if (inserted && event.kind === "message" && principal.kind === "human" && this.#runner.unparkForBudget()) await this.#wakeBy(Date.now());
    if (this.#store.rows("SELECT 1 FROM inbox WHERE source = ? AND source_id = ? AND status = 'dropped' LIMIT 1", event.source, event.source_id).length === 0) await this.#wakeBy(Date.now() + BATCH_WINDOW_MS);
    return { accepted: true, duplicate: !inserted };
  }


  async budgetChanged(): Promise<void> {
    if (this.#runner.unparkForBudget()) await this.#wakeBy(Date.now());
  }

  // ------------------------------------------------------------------ listening in a group

  /**
   * What the chat's connector says of listening here: on or off, under which generation, kept for
   * how long, and where the chat itself is answered. Word of an earlier generation than is known
   * changes nothing. Where it is turned off, the chat is told in the system's own words that what
   * was kept is gone.
   * `members`: who the connector found in the chat as it was turned on.
   */
  async ambient(next: Listening, members: string[] = [], options: { told?: boolean } = {}): Promise<"changed" | "same" | "late"> {
    if (typeof next?.on !== "boolean" || !Number.isInteger(next.gen) || next.gen < 0 || !Number.isInteger(next.retention_ms) || next.retention_ms <= 0 || (next.conf !== undefined && !Number.isInteger(next.conf))) throw new Error("not a state of listening");
    if (next.place !== undefined && (typeof next.place?.connector !== "string" || typeof next.place.address !== "object")) throw new Error("not a place");
    if (!Array.isArray(members) || members.length > 10_000 || members.some((each) => typeof each !== "string" || each === "")) throw new Error("members are a list of ids");
    const before = this.#side.state();
    // (The language is told before anything kept is emptied.)
    const zh = this.#speaksChinese();
    const result = this.#side.set(next, members);
    // (How long it keeps what is heard may have been shortened: its clearing is brought forward to match.)
    if (result === "same") {
      const clear = this.#side.nextWakeAt();
      if (clear !== null) await this.#wakeBy(clear);
    }
    // Turning off is said here, where the chat is answered, where the connector says the generation ending
    // was told of in the chat on a card (`told`), whatever this Brain was told of it: once for that generation.
    const place = next.place ?? before?.place;
    const said = result !== "late" && !next.on && options.told && place;
    if (said) this.#sayFixed(`listening:${next.gen}:off`, place, listeningLine("off", zh, next.retention_ms));
    if (said || result === "changed") await this.#wakeBy(Date.now());
    return result;
  }

  /**
   * A message written in the chat that does not mention the agent, as the connector heard it where
   * listening is on, under the generation it was on under then. One that replies to one of the
   * agent's own answers here (and not to a question card or anything else the system sent) is taken
   * as addressed: with what the connector found of it as such, as the person's own message, but
   * never by a question's code, and never as an approval (see approval.ts). Anything else is kept
   * apart, where it starts nothing (see SideChat).
   */
  async hear(event: InboundEvent): Promise<{ heard: boolean } | { addressed: true; accepted: true; duplicate: boolean }> {
    if (!event?.source || !event.source_id || !event.session_key || event.principal?.kind !== "human" || typeof event.principal.id !== "string") throw new Error("not a message that was heard");
    const gen = Number(event.data?.ambient_gen);
    if (!Number.isInteger(gen) || !this.#side.listening(gen)) {
      await this.#registryOffToo(gen, event);
      return { heard: false };
    }
    const parent = event.data?.parent_subject;
    const full = event.data?.if_addressed;
    if (typeof parent === "string" && typeof full === "object" && full !== null && !Array.isArray(full) && this.#answeredHere(parent, event.session_key)) {
      const { route_by_code: _code, ambient: _ambient, ambient_gen: _gen, parent_subject: _parent, if_addressed: _full, replied_to_agent: _replied, ...data } = full as Record<string, unknown>;
      return { addressed: true, ...(await this.ingest({ ...event, principal: { ...event.principal, explicit: true }, data: { ...data, replied_to_agent: true } })) };
    }
    if (this.#side.keep({ ...event, principal: { ...event.principal, explicit: false } }, gen)) await this.#wakeBy(this.#side.nextWakeAt() ?? Date.now());
    return { heard: true };
  }

  /**
   * Where recording was turned off here and the registry could not be told then (a member's fixed words,
   * as a Brain from before #179 took them), the connector, going by the registry, still passes on what it hears under that generation:
   * that is the sign to tell the registry again. At most once a minute; and here it stays off whatever
   * the registry answers (see SideChat.set: never back on under a generation it was off under).
   */
  async #registryOffToo(gen: number, event: InboundEvent): Promise<void> {
    const state = this.#side.state();
    const app = (event.data?.origin as { app_id?: unknown } | undefined)?.app_id;
    if (!state || state.on || gen !== state.gen || typeof app !== "string") return;
    const now = Date.now();
    if (now - Number(this.#store.meta("listening_off_retried") ?? 0) < 60_000) return;
    this.#store.setMeta("listening_off_retried", String(now));
    try {
      // (Only the generation it was turned off under here: one turned on since is not this one's to end.)
      const ended = await registry(this.env).disableChatAmbient(app, this.#store.scope().id, true, gen);
      if (ended) {
        this.#side.set({ on: false, gen: ended.gen, retention_ms: state.retention_ms });
        await registry(this.env).markAmbientCleared(app, this.#store.scope().id, ended.gen, ended.announced_gen);
      }
    } catch {
      // Told again the next time something is passed on here.
    }
  }

  /** A message heard here was taken back where it was written: its words go. */
  async heardRecalled(source: string, sourceId: string): Promise<boolean> {
    return this.#side.recalled(String(source), String(sourceId));
  }

  /** People came into the chat, or left it, as its connector heard. */
  async heardMembers(change: { joined?: string[]; left?: string[]; at?: number }): Promise<void> {
    const ids = (list: unknown): string[] => (Array.isArray(list) ? list.filter((each): each is string => typeof each === "string" && each !== "").slice(0, 1_000) : []);
    const at = Number.isFinite(change?.at) && Number(change.at) > 0 ? Number(change.at) : Date.now();
    this.#side.left(ids(change?.left), at);
    this.#side.joined(ids(change?.joined), at);
  }

  /** Whether a message names one of the agent's own answers in this conversation, as delivered here, and not a question the system put. */
  #answeredHere(subject: string, sessionKey: string): boolean {
    const answered = this.#store.rows("SELECT 1 FROM said a JOIN sessions s ON s.id = a.session_id WHERE s.session_key = ? AND a.receipt_subject = ? LIMIT 1", sessionKey, subject).length > 0;
    const asked = this.#store.rows("SELECT 1 FROM outbox WHERE ask IS NOT NULL AND json_extract(receipt, '$.subject') = ? LIMIT 1", subject).length > 0;
    return answered && !asked;
  }

  /**
   * Which of the fixed words about listening a message is, as its connector found them in the sender's own
   * ordinary words, where it counts as such: a member's own ordinary message, in a chat that was ever told
   * of listening.
   */
  #listeningCommandIn(event: InboundEvent): "off" | "status" | undefined {
    if (this.#store.scope().kind !== "chat" || event.kind !== "message" || !this.#isDecider(event.principal, event.source)) return undefined;
    const data = event.data ?? {};
    if (this.#stopWords(event)) return "off";
    if (this.#side.state() === undefined) return undefined;
    // (Nor a reply to one of the agent's answers that does not mention it: that is said to the answer, not the fixed words.)
    if (["card", "question", "reply_only", "routed_from", "about_question", "replied_to_agent"].some((key) => data[key] !== undefined)) return undefined;
    return data.listening_words === "off" || data.listening_words === "status" ? data.listening_words : undefined;
  }

  /**
   * Whether a message is a member's words to stop recording, mentioning the agent, as its connector found them
   * in their own ordinary words: answered wherever they are said (a chat never recorded in, a reply to a
   * question), that they change nothing and only an admin can. Not where they did not mention it.
   */
  #stopWords(event: InboundEvent): boolean {
    return this.#store.scope().kind === "chat" && event.kind === "message" && this.#isDecider(event.principal, event.source) && event.data?.listening_words === "off" && event.data.replied_to_agent === undefined;
  }

  /**
   * Answers a member's fixed words about listening, in the system's own words: how it stands, or, to words
   * to stop it, that only an admin can. Nothing is changed by them.
   */
  async #listeningSaid(command: "off" | "status", event: InboundEvent): Promise<void> {
    // (Never told of recording here: not on, as far as this chat goes.)
    const state: Listening = this.#side.state() ?? { on: false, gen: 0, retention_ms: AMBIENT_RETENTION_MS };
    const answerAt = event.reply_to ?? state.place;
    if (answerAt) this.#sayFixed(`listening:said:${event.source}:${event.source_id}`, answerAt, listeningLine(command === "off" ? "adminOnly" : state.on ? "isOn" : "isOff", this.#speaksChinese(), state.retention_ms));
    await this.#wakeBy(Date.now());
  }

  /** One of the system's own lines, kept to be sent where it is to go, once. */
  #sayFixed(idem: string, target: Target, text: string): void {
    const now = Date.now();
    this.#store.sql.exec("INSERT OR IGNORE INTO outbox (idem, run_id, target, text, next_at, created_at) VALUES (?, NULL, ?, ?, ?, ?)", idem, JSON.stringify(target), text, now, now);
  }

  /** Whether the latest words written here, to the agent or among people, are Chinese; undefined where nothing written here tells yet (the system's own lines are then said in both). */
  #speaksChinese(): boolean | undefined {
    const latest = this.#store.rows<{ text: string }>(
      "SELECT text FROM (SELECT text, received_at AS at FROM inbox WHERE kind = 'message' AND text IS NOT NULL UNION ALL SELECT text, received_at AS at FROM side_chat WHERE text IS NOT NULL) ORDER BY at DESC LIMIT 1",
    )[0]?.text;
    return latest === undefined ? undefined : /[\u4e00-\u9fff]/.test(latest);
  }

  // ------------------------------------------------------------------ the wake cycle

  async #turnAccess(id: string, viewer: ConnectorViewer) {
    const scope = this.#store.scope();
    const turns = this.#store.turns;
    const record = turns?.get(id);
    if (!turns || !record || viewer.tenant !== scope.tenant || !viewer.entry) return null;
    const authority = turns.authority(record,scope);
    // A web link extends its source-visible group view only. A registered admin, including one recognized through a live link,
    // retains the usual redacted panel for any turn, including private turns.
    const admin = viewer.role === "agentAdmin";
    const groupLink = scope.kind === "chat" ? viewer.linked : undefined;
    const audience = {entry:viewer.entry, linked:groupLink};
    const owner = ownedBy(audience,authority.entry);
    let member = owner && viewer.entry.issuer === "web" && scope.kind === "user" &&
      viewer.entry.realm === scope.tenant && viewer.entry.subject === scope.id &&
      await registry(this.env).hasWebMember(scope.tenant,scope.id);
    const chat = viewerChatEntry({...viewer, linked:groupLink});
    if (chat && authority.entry?.issuer === "feishu" && authority.entry.realm === chat.realm) {
      const who = await verifiedGithubEntry(this.env,scope.tenant,chat);
      if (who && scope.kind === "user") member = owner && scope.id === who.open_id;
      if (who && scope.kind === "chat") {
        const standing = await standsInChat(this.env,who.chat_app_id,scope.id,who.open_id,who.tenant_key);
        if (standing === "unknown" && !admin) throw new Error("Group membership is temporarily unavailable");
        member = standing === "yes";
      }
    }
    if (!member && !admin) return null;
    const inputs = this.#store.stops.inputs(id);
    const batch = authority.kind === "workflow" && this.#store.rows<{source:string}>("SELECT source FROM turn_origins WHERE kind='workflow' AND turn=?",id)[0]?.source;
    const controllerEntry = groupLink?.entry ?? viewer.entry;
    const controller = !!batch && member && (!groupLink || owner) &&
      await this.#workflows.mayStopBatch(batch,controllerEntry);
    const ownStop = mayStopTurn(audience,inputs,member,false,controller);
    // A coalesced turn can have a different canonical input. Attribute the stop to
    // the owner matched by the admitted inputs, preferring the represented owner.
    const represented = audience.linked?.entry;
    const linkedInput = ownStop && represented && inputs.some(input => ownedBy({entry:represented},input.entry));
    const attribution = linkedInput ? actingFor(audience,represented) :
      ownStop ? {actor:viewer.entry} : adminAttribution(viewer,viewer.entry);
    return { audience:member ? audience : {entry:viewer.entry}, detailed:member && owner, canControl:ownStop || (admin && inputs.length>0), ownStop, attribution, inputs };
  }

  /** `withDetail`: for the technical view, each step also carries its model, token counts and the size of what went into and came out of it. */
  async readTurnPanel(id: string, viewer: ConnectorViewer, technicalRef?: string, withDetail = false) {
    const seen = await this.#turnPanel(id, viewer, technicalRef);
    if (!seen) return null;
    const { panel, record } = seen;
    if (panel.technical_detail && withDetail) {
      const details = this.#store.turns!.details(record.id), standing = this.#store.turns!.standing(record.id);
      for (const step of panel.steps) {
        const detail = details.get(step.span_id);
        if (!detail) continue;
        const withheld = detail.withheld ?? standing.get(step.span_id);
        step.detail = withheld ? { model: detail.model, input_tokens: detail.input_tokens, output_tokens: detail.output_tokens, withheld } : detail;
      }
    }
    return panel;
  }

  /** A piece of one step's kept input or output, for the technical view only, as its sources stand now. */
  async readStepPart(id: string, viewer: ConnectorViewer, technicalRef: string, span: string, part: "input" | "output", offset: number) {
    const seen = await this.#turnPanel(id, viewer, technicalRef);
    if (!seen?.panel.technical_detail || !seen.panel.steps.some((step) => step.span_id === span)) return null;
    const piece = this.#store.turns!.part(seen.record.id, span, part, offset);
    if (!piece) return null;
    const withheld = this.#store.turns!.standing(seen.record.id).get(span);
    if (withheld) return { withheld };
    const { started_at: _, ...rest } = piece;
    return rest;
  }

  /** The panel as this viewer may see it, with the technical view offered only to the person whose request the turn answers. */
  async #turnPanel(id: string, viewer: ConnectorViewer, technicalRef?: string) {
    const access = await this.#turnAccess(id, viewer);
    const turns = this.#store.turns;
    const record = turns?.get(id);
    if (!access || !turns || !record) return null;
    const panel = turns.panel(record, access.detailed, access.canControl, access.audience);
    if (
      technicalRef &&
      access.detailed &&
      access.inputs.every((input) => ownedBy(access.audience, input.entry)) &&
      (panel.steps.length || panel.deliveries.length)
    ) {
      const hasWebWork =
        this.#store.scope().kind === "user" &&
        this.#store.rows(
          `SELECT 1 FROM turn_origins a JOIN turn_runs r ON r.id=a.turn
         JOIN tasks t ON t.id=a.source JOIN task_where w ON w.task_id=t.id
         WHERE a.kind='task' AND coalesce(r.merged_into,r.id)=? AND t.session_key=?
         AND json_extract(w.target,'$.connector')='web' AND json_extract(w.target,'$.address.session')=? LIMIT 1`,
          id,
          webSessionKey,
          webSessionKey,
        ).length > 0;
      if (!hasWebWork) panel.technical_detail = { ref: technicalRef };
    }
    return { panel, record };
  }

  async stopTurn(id: string, viewer: ConnectorViewer, revision: number) {
    const access = await this.#turnAccess(id,viewer);
    if (!access?.canControl || !viewer.entry || !this.#store.turns?.get(id)) return null;
    if (access.ownStop && access.attribution.on_behalf_of && !await linkIsCurrent(this.env,viewer)) return null;
    if (!access.ownStop && !await liveViewerAdmin(this.env,viewer)) return null;
    // New members of a coalesced batch need their own authorization.
    if (JSON.stringify(access.inputs) !== JSON.stringify(this.#store.stops.inputs(id))) return null;
    const result = this.#store.stops.stop(id,revision,access.attribution,request=>this.#requests.endRequest(request,"cancelled","the turn was stopped"), task=>this.#closeStoppedQuestions(task));
    const record = this.#store.turns.get(id)!;
    if (result === "stopped") await this.#wakeBy(Date.now());
    return {result, panel:this.#store.turns.panel(record,access.detailed,false,access.audience)};
  }

  async groupConversation(
    viewer: ConnectorViewer,
    realm: string,
    since: number,
    mark: { before: number; ceiling: number } | undefined,
    limit: number,
    access: GroupReportAccess,
  ) {
    return groupConversation(this.#store, viewer, realm, since, mark, limit, access);
  }

  async directoryWorks(viewer: ConnectorViewer, origin: string, keys: WorkKey[], since: number) {
    const rows = this.#directory?.works
      ? projectWorks(this.#store, viewer, origin, keys, since)
      : [];
    const version = Number(
      this.#store.rows<{ seq: number }>(
        "SELECT seq FROM sqlite_sequence WHERE name='directory_outbox'",
      )[0]?.seq ?? 0,
    );
    const pending =
      this.#store.rows("SELECT 1 FROM directory_outbox WHERE kind IN ('task','turn') LIMIT 1")
        .length > 0;
    return { rows, version, pending };
  }

  async directoryBindings(viewer: ConnectorViewer, origin: string, keys: BindingKey[]) {
    return this.#directory ? projectBindings(this.#store,this.env,viewer,origin,keys) : [];
  }

  async directoryPrepare() { return this.#directory ? {changes:this.#directory.prepare(),lag:this.#directory.lag()} : null; }
  async directoryAck(changes: DirectoryChange[]) { return this.#directory?.ack(changes) ?? false; }

  async consoleTimerIds(after: string) {
    return this.#store.rows<{id: string}>("SELECT id FROM timers WHERE id>? AND json_extract(data,'$.task_id') IS NULL ORDER BY id LIMIT 64", after).map(row => row.id);
  }

  async consoleTimerPageCandidates(viewer: ConnectorViewer, ids: string[]) {
    return timerCandidates(this.#store, viewer, ids);
  }

  async consoleTimerBatch(viewer: ConnectorViewer, candidates: TimerCandidate[]) {
    return consoleTimerBatch(this.env, this.#store, viewer, candidates);
  }

  async consoleTimerView(viewer: ConnectorViewer, id:string, detail:boolean) {
    const result = await consoleTimer(this.env,this.#store,viewer,id,detail);
    return result && (result === "unavailable" ? result : detail ? result.detail : result.item);
  }
  async consoleRequestTimerPrompt(viewer:ConnectorViewer,input:TimerResumeInput) {
    const result = await requestTimerPrompt(this.env,this.#store,this.#outbox,viewer,input.id,input);
    if (result === "queued") await this.#wakeBy(Date.now());
    return result;
  }
  async consoleStopTimer(viewer: ConnectorViewer, id: string, etag: string, key: string) {
    const result = await stopConsoleTimer(this.env, this.#store, this.#outbox, viewer, id, etag, key);
    if (typeof result === "object" && result.receipt.cancelled) await this.#wakeBy(Date.now());
    return result;
  }
  async consoleResumeTimer(viewer: ConnectorViewer, input:TimerResumeInput) {
    const result = await resumeTimer(this.env,this.#store,viewer,input);
    if (result === "resumed") await this.#wakeBy(Date.now());
    return result;
  }

  async legacyWorkflowIndex() {
    return legacyWorkflowIndex(this.#store);
  }
  async consoleWorkflows(viewer: WorkflowViewer, id?: string, after?: string, limit?: number, place?: ProvenWorkflowPlace) {
    return workflowPage(this.env,this.#store,viewer,id,after,limit,place);
  }
  async consoleStop(viewer: WorkflowViewer, input: StopInput) {
    return stopWorkflow(this.env,this.#store,this.ctx.storage,viewer,input,id => this.#workflows.runtime.remove(id));
  }
  async resumeAuthorizationTimers(tenant:string, owner:string, account:string, generation:number) {
    restoreAccountTimers(this.#store,tenant,owner,account,generation);
    const at = this.#timers.nextWakeAt(Date.now());
    if (at !== null) await this.#wakeBy(at);
  }
  async resumeAuthorizationDependents(tenant:string, owner:string, account:string, generation:number, mark?:string) {
    if (!teamWorkflowsEnabled(this.env) || tenant !== this.#store.scope().tenant) return;
    await this.resumeAuthorizationTimers(tenant,owner,account,generation);
    const pending = await this.#workflows.recovery.installed(tenant,{owner,account,generation,mark});
    await this.#wakeBy(Date.now());
    return !!pending || (this.#store.rows("SELECT 1 FROM sqlite_master WHERE type='table' AND name='timer_grant_pauses'").length > 0 &&
      this.#store.rows("SELECT 1 FROM timer_grant_pauses WHERE owner=? LIMIT 1",owner).length > 0);
  }
  async pauseRevokedGrant(tenant: string, grant: GrantImpact, revoked: RevokedGrant) {
    if (!teamWorkflowsEnabled(this.env)) return {timers:[],workflows:[]};
    const affected = pauseGrantDependents(this.#store,this.ctx.storage,tenant,grant,revoked,
      id => this.#workflows.runtime.remove(id),(id,generation,def) => this.#workflows.recovery.paused(id,generation,def), id=>{
      const session=this.#store.rows<{id:string}>("SELECT s.id FROM timers t JOIN sessions s ON s.session_key=t.session_key WHERE t.id=?",id)[0];
      if (session) sayLapsed(this.#store,this.#outbox,session.id,id);
    });
    if (affected.workflows.length || affected.timers.length) await this.#wakeBy(Date.now());
    return affected;
  }
  async authorizationImpact(tenant: string, grant: GrantImpact, visible: boolean, viewer: ConnectorViewer) {
    const found = grantImpact(this.#store,tenant,grant);
    if (visible) {
      if (!found.timers.length) return found;
      const timers = await timerDependants(this.env, this.#store, viewer, found.timers);
      return { ...found, timers, ...(timers.length < found.timers.length && { hasHiddenDependents: true as const }) };
    }
    const result: Affects = {timers:[], workflows:[]};
    appendImpact(result,found,false);
    return result;
  }
  workflowCommentPosted(call: string, owner: string, repositoryId: number, commentId: number) {
    return this.#workflows.runtime.effects.postedComment(call,owner,repositoryId,commentId);
  }

  async workflowEventReady(repository:string) {
    if (this.#workflows.runtime.eventReady(repository)) await this.#wakeBy(Date.now());
  }

  publicAuthorizationOpen(entry: string) {
    return this.#requests.publicAuth.isOpen(entry);
  }

  selectPublicAuthorizationAttempt(entry: string, nonce: string) {
    return this.#requests.publicAuth.selectAttempt(entry, nonce);
  }

  openPublicAuthorization(entry: string) {
    return this.#requests.publicAuth.open(entry);
  }

  async returnPublicAuthorizationCode(input: import("./public-authorization").CodeReply) {
    const handled = await this.#requests.publicAuth.receive(input, (id, why) => this.#requests.endRequest(id, "void", why));
    if (handled) await this.#wakeBy(Date.now());
    return handled;
  }

  async alarm(): Promise<void> {
    this.#listed();
    let failed = false;
    try {
      await this.#store.stops.settle((session,task) => Promise.all([
        this.#tasks.cancel(session,task),
        ...this.#workerOperations(task).map(({id,repo}) =>
          this.env.BRAIN.getByName(scopeName({tenant:this.#store.scope().tenant,kind:"repo",id:repo})).withdrawStoppedWorkerOperation(id)),
      ]));
      this.#runner.owed(Date.now());
      await this.#timers.fireDue(Date.now(), this.env);
      await this.#requests.settlePublicClaims();
      this.#requests.deadlines(Date.now());
      this.#reminderStrands(Date.now());
      this.#housekeeping(Date.now());
      this.#side.purge(Date.now());
      this.#watch.due(Date.now());
      await this.#watch.updatesDue(Date.now());
      await this.#ci.settle(Date.now());
      await this.#operations.settleWords(Date.now());
      await this.#operationRunner.settle(Date.now());
      await this.#operationChat.due(Date.now(),id=>this.#operationVisible(id));
      await this.#holdersOwed();
      await this.#outbox.flush();
      await this.#tasks.settle();
      // A few runs per wake-up at most, so one busy scope cannot hold an invocation forever.
      for (let i = 0; i < 3; i++) {
        const runId = await this.#runner.next();
        if (!runId) break;
        await this.#runner.execute(runId);
        await this.#outbox.flush();
        // Messages this run dealt with no longer show that they are being handled: at once, not after the runs that follow.
        await this.#marks.clear(Date.now());
        if (this.#store.meta("active_run")) break;
      }
      if (this.env.TEAM_WORKFLOWS === "dispatch") {
        await this.#workflows.runtime.due(Date.now());
        await this.#mcpWorkflows.due(Date.now());
        await this.#outbox.flush();
      } else if (!workflowOntologyActive(this.env)) {
        await this.#mcpWorkflows.due(Date.now());
      }
      // And any whose removal is due again, also when no run was made.
      await this.#marks.clear(Date.now());
    } catch (err) {
      // A wake-up that fails is not left to be tried again at once and for ever: how many have failed in a row is
      // kept, and the next is put off by more each time (see `#rearm`). What failed is noted without its words,
      // which can quote what was being handled. (A run that keeps failing is given up by its own count: see Runner.)
      failed = true;
      this.#store.setMeta("wake_failures", String(Number(this.#store.meta("wake_failures") ?? 0) + 1));
      this.#store.log("wake_failed", { failures: Number(this.#store.meta("wake_failures")), kind: err instanceof Error ? err.name : typeof err });
    } finally {
      if (this.#directory) {
        this.ctx.waitUntil(this.#directory.flush((changes, lag) => registry(this.env).publishDirectory(this.#store.scopeName(), changes, lag)).catch(() => undefined));
      }
      if (!failed && this.#store.meta("wake_failures") !== undefined) this.#store.sql.exec("DELETE FROM meta WHERE key = 'wake_failures'");
      await this.#rearm();
    }
  }

  /** Sets the alarm to `at` unless an earlier one is already set. */
  async #wakeBy(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || at < current) await this.ctx.storage.setAlarm(at);
  }

  /** One alarm serves everything: pick the earliest thing this object is waiting for. */
  async #rearm(): Promise<void> {
    const now = Date.now();
    const candidates: number[] = [];
    const timerIndexAt = Number(this.#store.meta("timer_index_retry"));
    if (timerIndexAt > 0) candidates.push(Math.max(now,timerIndexAt));
    const directoryAt = this.#directory?.nextWake(now);
    if (directoryAt != null) candidates.push(directoryAt);
    const cancellation = this.#store.stops.nextWakeAt();
    if (cancellation !== null) candidates.push(cancellation);
    const active = this.#runner.activeRun();
    if (active) candidates.push(active.retry_at ?? now + 1_000);
    else if (this.#store.rows("SELECT 1 FROM inbox WHERE status = 'pending' LIMIT 1").length > 0) candidates.push(now + 200);
    // Each part says for itself when it next has something to do.
    for (const part of this.#parts) {
      const at = part.nextWakeAt(now);
      if (at != null) candidates.push(at);
    }
    // What is still owed for a run that was ended without its record being read is seen to again before long.
    if (this.#runner.owes()) candidates.push(now + 30_000);
    // (A reminder that fired once, with an item whose notice never got there: looked at again in a while.)
    const strands = strandedWake(this.#store, now);
    if (strands !== null) candidates.push(strands);
    // Housekeeping is work too: a scope that has gone quiet still has old records to remove.
    const turnPurgeAt = Number(this.#store.meta("turn_purge_at") ?? 0);
    if (turnPurgeAt > 0) candidates.push(turnPurgeAt);
    const housekeeping = Number(this.#store.meta("housekeeping_at") ?? 0);
    if (housekeeping > 0 && (this.#store.rows("SELECT 1 FROM inbox LIMIT 1").length ||
      (hasTurnRecords(this.#store.sql) && this.#store.rows("SELECT 1 FROM turn_runs LIMIT 1").length))) candidates.push(housekeeping);
    // (What is owed the registry of the messages this conversation holds something made from: soon.)
    if (this.#store.meta("holders_sync") !== undefined || this.#store.meta("holders_owed") !== undefined || this.#store.meta("holders_gone") !== undefined) candidates.push(Date.now() + 1_000);
    if (candidates.length === 0) return;
    // After wake-ups that failed, not sooner than a time that doubles with each, up to a minute.
    const failures = Number(this.#store.meta("wake_failures") ?? 0);
    const soonest = failures > 0 ? Math.min(60_000, 1_000 * 2 ** Math.min(failures, 6)) : 50;
    await this.ctx.storage.setAlarm(Math.max(Math.min(...candidates), now + soonest));
  }

  /**
   * Whether a piece of work done in a person's name that has ended still stands under what it
   * was done under: whoever keeps the authorisation is asked, with the condition and generation
   * the work was kept with. Gone (taken away, or the set-up changed), or not to be told: it does
   * not. One still under way is its request's to settle, and one kept with no condition has
   * nothing to ask about.
   */
  async #workStands(work: { id: string; state: string; condition: string | null; generation: number | null }): Promise<boolean> {
    const connector = this.#requests.record(work.id)?.connector;
    if (work.state === "open" || work.condition === null || work.generation === null || !connector) return true;
    try {
      return (await holds(this.env, connector, this.#store.scope(), work.condition, work.generation)).state !== "gone";
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------ records



  /** Once a day, removes what is finished and old. Nothing pending, running or recent is touched. */
  #housekeeping(now: number): void {
    const daily = Number(this.#store.meta("housekeeping_at") ?? 0) <= now;
    const turnPurgeAt = Number(this.#store.meta("turn_purge_at") ?? 0);
    if (!daily && !(turnPurgeAt > 0 && turnPurgeAt <= now)) return;
    const old = now - RETAIN_RECORDS_MS;
    this.#store.transaction(() => {
      if (purgeTurnRecords(this.#store.sql, old, now)) {
        this.#store.setMeta("turn_purge_at", String(now + 2 * 60_000));
      } else if (turnPurgeAt) {
        this.#store.sql.exec("DELETE FROM meta WHERE key='turn_purge_at'");
      }
      if (!daily) return;
      this.#store.setMeta("housekeeping_at", String(now + 86_400_000));
      this.#store.sql.exec("DELETE FROM github_low_questions WHERE expires<?",old);
      this.#store.sql.exec("DELETE FROM github_operation_origins WHERE expires<?",old);
      this.#store.sql.exec("DELETE FROM github_operation_locks WHERE expires<=?",now);
      this.#store.sql.exec("DELETE FROM github_operation_jobs WHERE id IN (SELECT id FROM github_operations WHERE expires<?)",old);
      this.#store.sql.exec("DELETE FROM github_operation_word_work WHERE request IN (SELECT id FROM github_operations WHERE expires<?)",old);
      this.#store.sql.exec("DELETE FROM github_operation_chat_closed WHERE request IN (SELECT id FROM github_operation_chats WHERE expires<?)",old);
      this.#store.sql.exec("DELETE FROM github_operation_word_delivery WHERE request IN (SELECT id FROM github_operation_chats WHERE expires<?)",old);
      this.#store.sql.exec("DELETE FROM github_operation_inputs WHERE request IN (SELECT id FROM github_operations WHERE expires<?)", old);
      this.#store.sql.exec("DELETE FROM github_operations WHERE expires<?", old);
      this.#store.sql.exec("DELETE FROM github_operation_words WHERE request IN (SELECT id FROM github_operation_chats WHERE expires<?)", old);
      this.#store.sql.exec("DELETE FROM github_operation_chats WHERE expires<?", old);
      // Old events lose their content but keep their identity for a year: the (source, source_id)
      // pair is what makes a replayed webhook a duplicate, and a signed webhook never expires.
      // (What the registry has it that this conversation holds by repositories taken as someone's is settled again once a
      // day: what nothing goes by any more is let go then (RFC #236).)
      toSync(this.#store, this.#store.rows<{ key: string }>("SELECT key FROM meta WHERE key LIKE 'held:%'").map((row) => row.key.slice("held:".length)));
      // (A message a repository could be taken from no longer can once its words go: where the registry was told this
      // conversation holds it, that is settled again (RFC #236).)
      toSync(this.#store, this.#store.rows<InboxRow>("SELECT * FROM inbox WHERE kind = 'message' AND status IN ('done', 'dead', 'dropped') AND received_at < ? AND text IS NOT NULL", old).filter((row) => reposIn(row.text ?? "").length > 0).flatMap((row) => markOf(row)?.subject ?? []));
      this.#store.sql.exec("UPDATE inbox SET text = NULL, data = NULL, reply_to = NULL WHERE status IN ('done', 'dead', 'dropped') AND received_at < ? AND text IS NOT NULL", old);
      this.#store.sql.exec("DELETE FROM inbox WHERE status IN ('done', 'dead', 'dropped') AND received_at < ?", now - RETAIN_AUDIT_MS);
      this.#store.sql.exec("DELETE FROM outbox WHERE status IN ('sent', 'dead', 'withdrawn', 'reconciling', 'void', 'unverified') AND created_at < ?", old);
      // Before what the index of work points at is cleared: a row still open for something that has
      // ended (ended while a version without the index ran, say) is given its end, with the time
      // it ended. A task's is its own last status. For a request, only an end that is about the work
      // itself (called off, out of time, no longer standing): that its answer was sent, or could
      // not be, does not say what the worker made of it, so that is not known.
      // One whose task or request is gone altogether is not known either.
      this.#store.sql.exec(
        `UPDATE work SET state = CASE t.status WHEN 'succeeded' THEN 'done' WHEN 'failed' THEN 'failed' WHEN 'cancelled' THEN 'cancelled' ELSE 'unknown' END, updated_at = t.updated_at
         FROM tasks t WHERE t.id = work.id AND work.state = 'open' AND t.status IN ('succeeded', 'failed', 'lost', 'cancelled')`,
      );
      this.#store.sql.exec(
        `UPDATE work SET state = CASE WHEN c.status IN ('cancelled', 'expired', 'void') THEN c.status ELSE 'unknown' END, updated_at = c.ended_at
         FROM continuations c WHERE c.id = work.id AND work.state = 'open' AND c.ended_at IS NOT NULL`,
      );
      this.#store.sql.exec("UPDATE work SET state = 'unknown' WHERE state = 'open' AND id NOT IN (SELECT id FROM tasks) AND id NOT IN (SELECT id FROM continuations) AND updated_at < ?", old);
      this.#store.sql.exec("DELETE FROM continuations WHERE ended_at IS NOT NULL AND ended_at < ?", old);
      // (With what was kept beside each by its id: what it read under, what it read back, what was set aside or owed of it.)
      for (const gone of this.#store.rows<{ id: string }>("DELETE FROM runs WHERE status != 'running' AND ended_at < ? RETURNING id", old)) {
        this.#store.sql.exec("DELETE FROM setup_disclosures WHERE run_id = ?", gone.id);
        for (const prefix of ["sources:", "history:", "review_choices:", "personal:", "run_owes:", "intent:", "anchor_try:", "writes:", "write_try:", "delegated_reads:"]) this.#store.sql.exec("DELETE FROM meta WHERE key = ?", `${prefix}${gone.id}`);
        // (What each reminder it set was to write by was judged under, by the run and the call: with the run.)
        this.#store.sql.exec("DELETE FROM meta WHERE key LIKE ? OR key LIKE ?", `writes:${gone.id}:%`, `write_try:${gone.id}:%`);
        // What a run ended without its record being read had written stays set aside for as long as any of it is
        // there: taken out now, and only then is the mark let go (both, or neither).
        if (this.#store.meta(`set_aside:${gone.id}`) !== undefined) {
          try {
            this.#store.transaction(() => {
              this.#store.sql.exec("DELETE FROM items WHERE run_id = ? AND (is_user = 0 OR item LIKE '%\"_carried\":true%')", gone.id);
              this.#store.sql.exec("DELETE FROM meta WHERE key = ?", `set_aside:${gone.id}`);
            });
          } catch {
            this.#store.log("set_aside_kept", { run: gone.id });
          }
        }
      }
      // (By when it last was due, not by when it was set: one set long ago that has only now fired
      // for the last time is still gone by, by the run its firing starts, for whom it may remind.)
      // And not while a firing of it is still to be taken up, however late it fired.
      // (Nor one whose delegation work handed over by it still goes by, while that work is unfinished: see delegation.ts.)
      const gone = this.#store.rows<{ delegation: string | null }>("DELETE FROM timers WHERE status != 'active' AND created_at < ? AND due_at < ? AND id NOT IN (SELECT d.timer_id FROM task_delegation d JOIN tasks t ON t.id = d.task_id WHERE t.status NOT IN ('succeeded', 'failed', 'lost', 'cancelled')) AND id NOT IN (SELECT json_extract(principal, '$.id') FROM inbox WHERE source = 'timer' AND status IN ('pending', 'claimed')) RETURNING delegation", old, old);
      timersGone(this.#store, gone);
      this.#store.sql.exec("DELETE FROM task_events WHERE at < ?", old);
      this.#store.sql.exec("DELETE FROM tasks WHERE status IN ('succeeded', 'failed', 'lost', 'cancelled') AND updated_at < ?", old);
      this.#store.sql.exec("DELETE FROM task_bounds WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_follows WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_handed WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_refusals WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_delegation WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_queued WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_releases WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_notes WHERE task_id NOT IN (SELECT id FROM tasks)");
      // What was to follow a task goes with the task; what a request had done, once none of its tasks is left and nothing of it waits.
      this.#store.sql.exec("DELETE FROM task_then WHERE task_id NOT IN (SELECT id FROM tasks)");
      // (What runs and work went by, by repositories taken as someone's (RFC #236): let go once nothing goes by it, nor is
      // anything still to go out on it; and what earlier passes left.)
      collectAnchors(this.#store);
      this.#store.sql.exec("DELETE FROM task_on WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_asked WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_lends WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_lends_shared WHERE task_id NOT IN (SELECT id FROM tasks)");
      // (What was attached to a task goes with it: work further down its line is then not shown to stand on it, and is not gone on from.)
      this.#store.sql.exec("DELETE FROM task_material WHERE task_id NOT IN (SELECT id FROM tasks)");
      // (A place is kept as long as what it is the place of: not by how old the words asked with are.)
      this.#store.sql.exec("DELETE FROM task_where WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM task_run WHERE task_id NOT IN (SELECT id FROM tasks)");
      this.#store.sql.exec("DELETE FROM timer_where WHERE timer_id NOT IN (SELECT id FROM timers)");
      this.#store.sql.exec("DELETE FROM run_place WHERE run_id NOT IN (SELECT id FROM runs)");
      this.#store.sql.exec("DELETE FROM answers_lost WHERE run_id NOT IN (SELECT id FROM runs)");
      this.#store.sql.exec("DELETE FROM outbox_reminds WHERE idem NOT IN (SELECT idem FROM outbox)");
      this.#store.sql.exec("DELETE FROM outbox_names WHERE idem NOT IN (SELECT idem FROM outbox)");
      this.#store.sql.exec("DELETE FROM reminded WHERE at < ?", old);
      this.#store.sql.exec("DELETE FROM request_acts WHERE request NOT IN (SELECT request FROM task_then) AND ('then:' || request) NOT IN (SELECT id FROM continuations WHERE status IN ('waiting', 'resuming'))");
      // The index of work is kept as long as what it points at: work that has ended, for the same time.
      this.#store.sql.exec("DELETE FROM work WHERE state != 'open' AND updated_at < ?", old);
      this.#store.sql.exec("DELETE FROM audit WHERE at < ?", now - RETAIN_AUDIT_MS);
      this.#store.sql.exec("DELETE FROM meta WHERE key GLOB 'control_tokens:*' AND key < ?", "control_tokens:" + new Date(old).toISOString().slice(0, 10));
      this.#store.sql.exec("DELETE FROM meta WHERE key LIKE 'tokens:%' AND key < ?", `tokens:${new Date(old).toISOString().slice(0, 10)}`);
      // Old transcript, beyond what any future run would be shown. The cut lands on a user turn, as
      // the window does, so a kept transcript never opens mid-exchange.
      for (const session of this.#store.rows<{ id: string }>("SELECT id FROM sessions WHERE updated_at < ?", old)) {
        const keepFrom = this.#store.rows<{ seq: number }>(
          "SELECT MIN(seq) AS seq FROM items WHERE session_id = ? AND is_user = 1 AND seq > (SELECT COALESCE(MAX(seq), 0) FROM items WHERE session_id = ?) - ?",
          session.id,
          session.id,
          RETAIN_ITEMS_PER_SESSION,
        )[0]?.seq;
        if (keepFrom != null) this.#store.sql.exec("DELETE FROM items WHERE session_id = ? AND seq < ?", session.id, keepFrom);
        // What the person was told in turns no longer kept goes with them (and not with the outbox rows, which age out on their own).
        this.#store.sql.exec("DELETE FROM said WHERE session_id = ? AND (run_id IS NULL OR run_id NOT IN (SELECT DISTINCT run_id FROM items WHERE session_id = ? AND run_id IS NOT NULL))", session.id, session.id);
      }
      // A proposal goes with the message that carried it (design §2 R3); one never carried, with the run's day.
      this.#store.sql.exec("DELETE FROM proposals WHERE (said_subject IS NOT NULL AND NOT EXISTS (SELECT 1 FROM said s WHERE s.receipt_subject = proposals.said_subject)) OR (said_subject IS NULL AND created_at < ?)", Date.now() - 24 * 3_600_000);
    });
  }


  // ------------------------------------------------------------------ runs

  // ------------------------------------------------------------------ requests that wait
  //
  // Kept in ./requests. What is here is only what the wake cycle and the connectors call.

  /** Called by a connector when something changed for one of its subjects: see Requests.conditionReported. */
  /**
   * Whether the messages a request that waited rests on stand on their platform now, asked of each one's connector
   * (RFC #257 §24.4): an edit the platform sends no event for, or a recall not heard of, is found here and recorded, so
   * that every check after goes by it. "later" where a platform could not be asked; a connector that cannot verify the revision requires a fresh request. Only bases that waited (held): a request acting at once goes by what it was sent.
   */
  // (Positive answers, by message, for a short while: asked only where what was lent is used, which may be often.)
  readonly #platformSeen = new Map<string, { key: string; at: number }>();

  async #platformStands(ids: string[], cacheMs = 0, includeImmediate = false): Promise<PlatformStanding> {
    const observations = new Map<string, { mark: Mark; bases: string[] }>();
    const bases = new Set(ids.map((id) => resolveBasis(this.#store, id)));
    for (const id of bases) {
      const basis = basisOf(this.#store, id);
      if (basis.unverifiable) return "unverifiable";
      if (!basis.held && !includeImmediate) continue;
      for (const mark of basis.marks ?? []) {
        const key = JSON.stringify([mark.subject, mark.revision, mark.holder, mark.snapshot, mark.inboxRow]);
        const existing = observations.get(key);
        if (existing) existing.bases.push(id);
        else observations.set(key, { mark, bases: [id] });
      }
    }
    let later = false;
    for (const [key, { mark, bases: owners }] of observations) {
      const { subject, snapshot } = mark;
      const named = /^([A-Za-z0-9_-]+):message:(.+)$/.exec(subject);
      if (!named) {
        const connector = subject.split(":", 1)[0]!;
        if (!canRevisit(connector)) return "unverifiable";
        try {
          const live = await standingOf(this.env, connector, this.#store.scope(), subject);
          if (!live) return "unverifiable";
          if (!Number.isSafeInteger(live.revision) || (!live.deleted && !live.holder)) return "later";
          this.#revisions.revise(subject, live.revision, live.deleted, live.holder);
          if (live.deleted || live.revision !== mark.revision || live.holder !== mark.holder) return "no";
        } catch {
          later = true;
        }
        continue;
      }
      const seen = this.#platformSeen.get(subject);
      if (cacheMs > 0 && seen?.key === key && Date.now() - seen.at < cacheMs) continue;
      // Without a frozen snapshot, an inbox row can route the check, but cannot supply an earlier version.
      let data: Record<string, unknown>;
      if (snapshot) {
        data = { ...snapshot };
      } else if (immutableInbox(named[1])) {
        data = {};
      } else {
        const row = this.#store.rows<InboxRow>("SELECT * FROM inbox WHERE source = ? AND source_id = ? LIMIT 1", named[1], named[2])[0] ?? this.#store.rows<InboxRow>("SELECT * FROM inbox WHERE source = ? ORDER BY id DESC LIMIT 1", named[1])[0];
        data = { origin: JSON.parse(row?.data ?? "{}").origin };
      }
      const now = await currentRevision(this.env, named[1], this.#store.scope(), { data }, subject, () => {
        if (mark.inboxRow === undefined) return "no baseline";
        const row = this.#store.rows<{ id: number }>("SELECT id FROM inbox WHERE source = ? AND source_id = ? AND kind = 'message' AND text IS NOT NULL", named[1], named[2])[0];
        if (!row) return "no baseline";
        return { edited: row.id !== mark.inboxRow, revision: row.id };
      });
      if (now === "unsupported") return "unverifiable";
      if (now === "no baseline") {
        for (const owner of owners) {
          if (missingBaseline(this.#store, owner, Date.now()) === "unverifiable") return "unverifiable";
        }
        later = true;
        continue;
      }
      if (now === "unknown") {
        later = true;
        continue;
      }
      if (now === "gone") {
        this.#revisions.revise(subject, Number.MAX_SAFE_INTEGER, true, "");
        return "no";
      }
      if (now.edited) {
        this.#revisions.revise(subject, Math.max(1, now.revision), false, `edited:${now.revision}`);
        return "no";
      }
      this.#platformSeen.set(subject, { key, at: Date.now() });
    }
    // Another boundary may have ended this same request while the platform was being asked.
    if ([...bases].some((id) => basisOf(this.#store, id).unverifiable)) return "unverifiable";
    return later ? "later" : "yes";
  }

  /**
   * Asked by whatever is about to do something in a person's name for a call made here, at the
   * last moment before it does. "withdrawn": what was to follow a task has been taken back, or the
   * request it waited as has ended; it is not to be done. "held": the person has said something
   * since in that conversation that has not been taken up (it may be "do not"); it is put off, not
   * given up. "go": it may be sent, and, for what follows a task, that is written down in this
   * very step: taking it back afterwards is told that it was too late (see Tasks.withdrawThen),
   * so that the sending and the taking back are decided by one record, here. A call nothing is
   * kept of was made in the run of the person's own message, and goes.
   */
  async aboutToSend(call: string, attempt?: { attempt: string; grant: string }): Promise<"go" | "held" | "withdrawn"> {
    if (call.startsWith("pr-undo:")) {
      const id = call.slice("pr-undo:".length);
      const saved = this.#store.meta("pr_undo:" + id);
      if (!saved) return "withdrawn";
      const undo = JSON.parse(saved) as { task: string; run: string; after: number };
      const binding = taskReview(this.#store, undo.task);
      if (!binding) return "withdrawn";
      const held = await basisHolds(this.#store, id, () => this.#holdersOwed(), (subjects) => registry(this.env).recalledOf(subjects));
      const platform = await this.#platformStands([id], 0, true);
      if (held !== "yes" || platform !== "yes") return "withdrawn";
      const newer = this.#store.rows("SELECT 1 FROM inbox i JOIN tasks t ON t.id = ? AND t.session_key = i.session_key WHERE i.id > ? AND i.source = 'feishu' AND i.kind = 'message' AND (json_extract(i.principal, '$.id') = ? OR i.run_id = ?) LIMIT 1", undo.task, undo.after, binding.who, undo.run);
      return !newer.length && basisHoldsNow(this.#store, id) === "yes" ? "go" : "withdrawn";
    }
    if (call.startsWith("pr-review:")) {
      const task = call.slice("pr-review:".length);
      const binding = taskReview(this.#store, task);
      if (!binding || binding.brain !== this.#store.scopeName()) return "withdrawn";
      const held = await this.#tasks.requestsHoldNow(task);
      if (held === "later") return "held";
      const active = this.#store.rows("SELECT 1 FROM tasks WHERE id = ? AND status IN ('dispatching','running','needs_input','unconfirmed')", task).length > 0;
      const resuming = guidanceEnabled(this.env) && binding.afterSetup === "post" && this.#store.rows(
        "SELECT 1 FROM review_setup_waits w JOIN tasks t ON t.id=w.task_id WHERE t.id=? AND t.status='succeeded' AND w.expires>?",task,Date.now()).length > 0;
      return (active || resuming) && held === "yes" && notSteered(this.#store, task, binding) && basisHoldsNow(this.#store, binding.basis) === "yes" ? "go" : "withdrawn";
    }
    // The last check before anything is sent (RFC #257 §24.4): the request's one acting basis, by its id (the call;
    // what follows work, the hand-over's). Taken back or edited: nothing is sent; its hold not confirmed yet: put off.
    // (Asked first: it may wait. Everything after it is read afresh, as it stands once it has answered.)
    // (Every wait first: settling with the registry, asking it of recalls, settling what a request kept from before went
    // by. Then, with nothing waited on between, everything read as it stands now and gone by in one step: an edit or a
    // recall that came during a wait is seen.)
    const basisId = resolveBasis(this.#store, call);
    const anchorsOf = () =>
      call.startsWith("then:")
        ? this.#store.rows<{ events: string }>("SELECT events FROM task_then WHERE request = ?", call.slice("then:".length)).flatMap((row) => (JSON.parse(row.events) as { anchors?: { marks?: Mark[] }[] }).anchors ?? [])
        : this.#store.rows<{ events: string }>("SELECT events FROM continuations WHERE id = ?", call).flatMap((row) => (JSON.parse(row.events) as { anchors?: { marks?: Mark[] }[] }).anchors ?? []);
    const asked = await basisHolds(this.#store, basisId, () => this.#holdersOwed(), (subjects) => registry(this.env).recalledOf(subjects));
    await keptAnchorsHold(this.#store, anchorsOf(), () => this.#holdersOwed());
    // (A request that waited: its messages as they stand on their platform now; an edit found there is recorded, and
    // read below with everything else. Not to be asked just now: put off.)
    const platform = await this.#platformStands([basisId]);
    if (platform === "later") return "held";
    if (platform === "no") return "withdrawn";
    if (platform === "unverifiable") {
      this.#requests.originalUnverified(call);
      return "withdrawn";
    }
    // — From here on nothing is waited on. —
    const now = basisHoldsNow(this.#store, basisId);
    const holds = asked === "no" || now === "no" ? "no" : asked === "none" || now === "none" ? "none" : asked === "later" || now === "later" ? "later" : "yes";
    const kept = this.#store.rows<{ person: string | null; status: string; session_key: string }>("SELECT c.person, c.status, s.session_key FROM continuations c JOIN sessions s ON s.id = c.session_id WHERE c.id = ?", call)[0];
    if (kept && kept.status !== "resuming") return "withdrawn";
    if (holds === "no") return "withdrawn";
    if (holds === "later") return "held";
    // (Never frozen: a kept request or what follows work from before bases were kept is not gone on with; a call of a
    // run with none is one that never acted in a person's name through the identity rule, and is left as it was.)
    if (holds === "none" && (kept || call.startsWith("then:"))) return "withdrawn";
    // (And what a request kept from before went by, carried with it: as kept with the request, or with what follows work.)
    const anchorsNow = keptAnchorsNow(this.#store, anchorsOf());
    if (anchorsNow === "no") return "withdrawn";
    if (anchorsNow === "later") return "held";
    if (kept?.person && unheard(this.#store, kept.session_key, kept.person)) return "held";
    if (!call.startsWith("then:")) return "go";
    const request = call.slice("then:".length);
    const of = this.#store.rows<{ session_key: string; requested_by: string | null; withdrawn: number }>("SELECT t.session_key, t.requested_by, n.withdrawn FROM task_then n JOIN tasks t ON t.id = n.task_id WHERE n.request = ?", request);
    if (of.length === 0 || of.some((each) => each.withdrawn !== 0)) return "withdrawn";
    if (of.some((each) => each.requested_by !== null && unheard(this.#store, each.session_key, each.requested_by))) return "held";
    // (No waiting between the looking and this: one step.) Under an executor's attempt, provisionally: until the executor
    // says that attempt was claimed, whoever reads this asks it (see settleSending); it alone knows.
    this.#store.transaction(() => {
      this.#store.sql.exec("UPDATE request_acts SET sending = 1 WHERE request = ?", request);
      if (attempt) this.#store.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", `${SEND_ATTEMPT}${request}`, JSON.stringify(attempt));
    });
    return "go";
  }

  /** See reminder-confirm.ts stranded: asked again, or ended and said so, without details. */
  #reminderStrands(now: number): void {
    const { asks, ends } = strandedOf(this.#store, now);
    for (const last of asks) {
      this.#store.transaction(() => {
        const why = (last as { perhaps_arrived?: boolean }).perhaps_arrived ? "it could not be verified that its earlier notice got there" : "its earlier notice did not get there";
        queueNotice(this.#store, this.#outbox, { timer: last.timer, made: last.made, setter: last.setter, session_id: last.session_id, place: last.place, item: last.item, firing: last.firing }, why);
      });
    }
    for (const end of ends) {
      this.#store.transaction(() => {
        if (this.#store.rows<{ status: string }>("SELECT status FROM timers WHERE id = ?", end.timer)[0]?.status !== "done") return;
        this.#store.sql.exec("UPDATE timers SET status = 'cancelled' WHERE id = ?", end.timer);
        confirmCalledOff(this.#store, end.timer);
        this.#outbox.notify(`reminder_not_run:${end.timer}`, end.session_id, null, this.#outbox.notice(end.unverified ? "reminderNotVerified" : "reminderNotRun", end.session_id), undefined, end.place ? { target: end.place } : undefined);
      });
    }
  }

  /** Compose one status line for the original audience immediately before delivery. */
  async #timerPauseLine(idem: string): Promise<{text:string} | "void"> {
    const record = this.#store.meta("timer_status_notice:"+idem);
    if (!record) return "void";
    const {timer,session,place} = JSON.parse(record);
    const scope = this.#store.scope();
    const snapshot = () => {
      const d = delegationOf(this.#store,timer);
      const row = this.#store.rows<{note:string;status:string;target:string|null}>(
        "SELECT t.note,t.status,w.target FROM timers t JOIN timer_where w ON w.timer_id=t.id WHERE t.id=?",timer,
      )[0];
      if (!d || d.place !== place || row?.target !== place || row.status === "cancelled" || delegationStands(this.#store,timer,d.created_at) !== "live") return;
      const prefix = "reminder_pause:"+timer+":";
      const marked = this.#store.rows<{key:string;value:string}>("SELECT key,value FROM meta WHERE key>=? AND key<? ORDER BY key",prefix,prefix+"￿");
      if (!marked.some(mark => JSON.parse(mark.value).notice === idem)) return;
      return {d, note:row.note.slice(0,160) || "定时任务", repos:marked.map(mark => mark.key.slice(prefix.length))};
    };
    const state = snapshot();
    if (!state) return "void";
    const {d} = state;
    const names:string[] = [];
    for (const repo of state.repos) {
      const previous = d.grants?.find(item => item.repo === repo);
      try {
        const identity = await readingIdentity(this.env,scope,repo,undefined,true);
        const id = identity.kind === "public" ? (identity.id ?? (typeof identity.repository === "object" ? identity.repository.id : undefined)) : undefined;
        if (id !== undefined && (!previous || previous.repo_id === id)) names.push(repo);
        else if (previous && (scope.kind === "user" || previous.basis.kind === "chat-bound") &&
          await showableReminderGrant(this.env,scope,d.origin,d.person,place,previous)) names.push(repo);
      } catch { /* A name that cannot be verified stays out of this audience's line. */ }
    }
    if (scope.kind === "chat" && (d.connector !== "feishu" ||
      await standsInChat(this.env,d.origin.app_id,scope.id,d.person,d.origin.tenant_key) !== "yes")) return "void";
    const latest = snapshot();
    if (!latest || latest.d.created_at !== d.created_at) return "void";
    const visible = names.filter(repo => latest.repos.includes(repo));
    const line = this.#outbox.notice("timerReadPaused",session);
    const repos = visible.length ? (/仓库/.test(line) ? "（"+visible.join("、")+"）" : " ("+visible.join(", ")+")") : "";
    return {text:line.replace(/\{note\}|\{repos\}/g, key => key === "{note}" ? latest.note : repos)};
  }

  /** See OutboxHost.confirmGate. */
  async #confirmGate(idem: string): Promise<{ text: string } | "plain" | "void"> {
    if (idem.startsWith("timer-read-paused:")) return this.#timerPauseLine(idem);
    // Whether the reminder and what it was set with still stand, as they are now (read again after any wait).
    const standing = (): ReturnType<typeof confirmPending> | undefined => {
      const pending = confirmPending(this.#store, idem);
      if (!pending) return undefined;
      const d = delegationOf(this.#store, pending.timer);
      if (!d || d.created_at !== pending.made || delegationStands(this.#store, pending.timer, pending.made) !== "live") return undefined;
      return pending;
    };
    const pending = standing();
    if (!pending) return "void";
    // (Only the line without details, still to be delivered: tried again as that, and nothing more.)
    if (pending.state === "redacted") return "plain";
    if (pending.state !== "asked") return "void";
    // (Waited too long to be delivered: given up, and asked again at the next firing.)
    if (!pending.delivered && Date.now() >= pending.at + UNDELIVERED_FOR_MS) return "void";
    const item = await this.#showableItem(pending);
    // (As it stands after those waits: called off, answered or given up meanwhile, it does not go.)
    const after = standing();
    if (!after || (after.state !== "asked" && after.state !== "redacted")) return "void";
    if (item && after.state === "asked") return { text: confirmText(this.#store, after, item) };
    return "plain";
  }

  /**
   * The one guard on showing a notice's details (the repository by name and number, the account), wherever they would be
   * shown: in the notice itself, or to the model choosing between notices (RFC #257 §4.5, §24.5.4). Where it was set
   * (with a place kept); who would see it (a person's own chat with the agent is theirs alone; a chat, of the
   * organisation's own with them still in it, now); and what it shows (the item still read as it was shown). Anything not
   * to be found out: not shown.
   */
  async #showableItem(pending: NonNullable<ReturnType<typeof confirmPending>>) {
    const d = delegationOf(this.#store, pending.timer);
    if (!d || !d.place || !pending.place) return undefined;
    const now = this.#store.scope().kind !== "chat" ? "yes" : d.connector === "feishu" && d.origin.app_id && d.origin.tenant_key ? await standsInChat(this.env, d.origin.app_id, this.#store.scope().id, d.person, d.origin.tenant_key).catch(() => "unknown" as const) : "unknown";
    if (now !== "yes") return undefined;
    return showableReminderGrant(this.env, this.#store.scope(), d.origin, d.person, d.place, pending.item).catch(() => undefined);
  }

  /**
   * The executor said "go" was not followed by a send (RFC #257 §4.3): its claim was declined (ended, taken back or
   * claimed meanwhile, or its giving changed). What follows work is given back as not being sent, so that it stands as
   * the executor's record does: still to be taken back, or ended by what that call comes to.
   */
  sendDeclined(call: string, attempt: string): void {
    if (!call.startsWith("then:")) return;
    const request = call.slice("then:".length);
    // (Only the attempt it was given for: a later one's go is its own.)
    if (this.#provisional(request)?.attempt !== attempt) return;
    this.#store.transaction(() => {
      this.#store.sql.exec("UPDATE request_acts SET sending = 0 WHERE request = ? AND result IS NULL", request);
      this.#store.sql.exec("DELETE FROM meta WHERE key = ?", `${SEND_ATTEMPT}${request}`);
    });
  }

  /** The executor claimed the attempt this "go" was given for: its being sent is final now (never given back). */
  sendClaimed(call: string, attempt: string): void {
    if (!call.startsWith("then:")) return;
    const request = call.slice("then:".length);
    if (this.#provisional(request)?.attempt === attempt) this.#store.sql.exec("DELETE FROM meta WHERE key = ?", `${SEND_ATTEMPT}${request}`);
  }

  #provisional(request: string): { attempt: string; grant: string } | undefined {
    const kept = this.#store.meta(`${SEND_ATTEMPT}${request}`);
    return kept ? (JSON.parse(kept) as { attempt: string; grant: string }) : undefined;
  }

  /**
   * Where what follows work was let go to be sent only provisionally (its executor's word of the claim not come back):
   * the executor is asked about that attempt, and that is final either way. Claimed there: sent, or may have been; it
   * stays let go. Not: given up there for good (it can never be claimed after), and here it is not being sent. "unknown":
   * the executor could not be asked just now; nothing is changed.
   */
  async settleSending(request: string): Promise<"settled" | "unknown"> {
    // Decided only by a final answer about the attempt that is current: one replaced while it was asked about (a new
    // "go" given meanwhile) is asked about again, a few times; still changing, not known just now.
    for (let tries = 0; tries < 3; tries++) {
      const kept = this.#provisional(request);
      if (!kept) return "settled";
      const answer = await this.env.GITHUB_GRANTS.getByName(kept.grant).attempt(kept.attempt).catch(() => "unknown" as const);
      if (answer === "unknown") return "unknown";
      const now = this.#provisional(request);
      // (Settled meanwhile by the executor's own word: as it stands.)
      if (!now) return "settled";
      if (now.attempt !== kept.attempt) continue;
      this.#store.transaction(() => {
        if (answer === "given_up") this.#store.sql.exec("UPDATE request_acts SET sending = 0 WHERE request = ? AND result IS NULL", request);
        this.#store.sql.exec("DELETE FROM meta WHERE key = ?", `${SEND_ATTEMPT}${request}`);
      });
      return "settled";
    }
    return "unknown";
  }

  /**
   * Called by a connector that has something to say in one of this scope's conversations that is
   * its own to say and nobody's answer: what became of something set up outside the conversation
   * (a chat linked to a repository, say). Said once for a name, however often it is called with
   * it, in the connector's own fixed words, where that conversation is answered. Whether it is
   * (now, or by an earlier calling) on its way: not where the conversation is not one of this
   * scope's, or there is nowhere of its own to answer it.
   */
  async announce(sessionKey: string, name: string, text: string, chat: { connector: string; app_id: string; chat_id: string }): Promise<{ ok: boolean }> {
    const session = this.#store.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", sessionKey)[0];
    // What changed for a whole chat is said to the chat, as a message of its own: under nobody's question (several
    // may have waited for it, each answered where they asked), and never wherever the conversation was last
    // answered. Only to the very chat this scope is: named by which chat and nothing else, so that it cannot be
    // one message's, one thread's or one person's. Anything else is said nowhere.
    const scope = this.#store.scope();
    if (!session || scope.kind !== "chat" || chat.chat_id !== scope.id) return { ok: false };
    // (A connector's words of something set up outside: a repository's name, say, which not every reader of the record may see.)
    this.#outbox.enqueue(`announce:${name}`, session.id, null, text.slice(0, 2_000), undefined, undefined, { target: JSON.stringify({ connector: chat.connector, address: { app_id: chat.app_id, chat_id: chat.chat_id } }), private: true });
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  /** Called by the registry: something was opened in a repository this chat watches (see Watch.opened). */
  async watchOpened(dest: Dest, item: Opened): Promise<{ ok: true }> {
    this.#watch.opened(dest, item);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  async discussionCurrent(subject: string, revision: number, holder: string): Promise<"current" | "changed" | "unknown"> {
    if (!this.#store.rows("SELECT 1 FROM revisions WHERE subject = ?", subject).length) return "unknown";
    return standingOfMark(this.#store, { subject, revision, holder }) === "stands" ? "current" : "changed";
  }

  async watchFromSetters(item: SetterEvent, versions: string[]): Promise<boolean> {
    const done = await this.#watch.setters.accept(item, versions);
    await this.#wakeBy(Date.now());
    return done;
  }

  async watchMention(dest: Dest, item: Mentioned, version: string): Promise<{ ok: true }> {
    this.#watch.mention(dest, item, version);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  /** Called by the registry: an update of something in a repository this chat watches (see Watch.update, RFC #231). */
  async watchUpdate(dest: Dest, item: Update): Promise<{ ok: true }> {
    this.#watch.update(dest, item);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  /** Called by the registry: words an update was told from were taken back on GitHub (see Watch.materialGone). */
  async watchMaterialGone(ref: string): Promise<{ ok: true }> {
    this.#watch.materialGone(ref);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  /** Where this conversation stands on the messages its timers were made from, told to the registry until it has it (see syncHolders). */
  async #holdersOwed(): Promise<void> {
    // (Bases of requests that have ended let go first, in one step with their holds: what is settled next lets them go.)
    try {
      collectBases(this.#store);
    } catch {
      // (Let go of next time.)
    }
    await syncHolders(this.#store, this.#store.scopeName(), registry(this.env), (subject) => this.#revisions.revise(subject, Number.MAX_SAFE_INTEGER, true, "")).catch(() => undefined);
  }

  /** Whether the delegation a piece of work was handed over by still stands (RFC #228; see Tasks.delegationLive). */
  async delegationLive(taskId: string, expected?: { timer: string; made: number }, write = false): Promise<boolean> {
    // (Where what was lent is used: the requests it rests on, as they stand on their platform too; a short-lived answer
    // will do here, and anything not known withholds it.)
    // (A token to write is lent only on a fresh asking: no answer kept from before goes for it.)
    return (await this.#tasks.requestsHoldNow(taskId, { expected, cacheMs: write ? 0 : 45_000 }).catch(() => "later" as const)) === "yes";
  }

  /** What is to be said here of this chat's watches' state, by the system, as it may be said when it is sent (see Watch.state). */
  async watchState(dest: Dest, notice: WatchNotice): Promise<{ ok: true }> {
    this.#watch.state(dest, notice);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  /** What this chat watches, to be said here by the system as it is when it is sent (see Watch.list). */
  async listRepoWatches(name: string, dest: Dest): Promise<{ ok: true }> {
    this.#watch.list(name, dest);
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  async conditionReported(connector: string, subject: string, event: string): Promise<{ ok: true }> {
    return this.#requests.conditionReported(connector, subject, event);
  }

  /**
   * A request for reviews made from here, settled only after it was answered (RFC #243 §4.4): who it asked, said where it
   * was asked, by the system, in fixed words, once for that call.
   */
  async reviewersSettled(sessionKey: string, call: string, url: string, who: string[], target?: string, timer?: string): Promise<{ ok: boolean; never?: true }> {
    // (One word of it, whichever way it is said: the same key as the word said as the call answered.)
    const idem = `reviewers-told:${call}`;
    // (Said already: that is the answer, however often asked.)
    if (this.#store.rows("SELECT 1 FROM outbox WHERE idem = ?", idem).length > 0) return { ok: true };
    const session = this.#store.rows<{ id: string }>("SELECT id FROM sessions WHERE session_key = ?", sessionKey)[0];
    // (No such conversation here: there is nowhere to say it, now or later.)
    if (!session) return { ok: false, never: true };
    if (who.length === 0) return { ok: true };
    // (By what a reminder was given to do: in the reminder's own words, and its writing used well.)
    const line = this.#outbox.notice(timer ? "timerReviewers" : "reviewersSettled", session.id);
    const zh = /[\u4e00-\u9fff]/.test(line);
    // (To the place it was asked, as frozen then; queued, not merely tried: answered done only once it is there.)
    this.#outbox.enqueue(idem, session.id, null, line.replace("{who}", who.map((each) => (each.startsWith("team:") ? `@${each.slice(5)}` : `@${each}`)).join(zh ? "、" : ", ")).replace(/\{url\}/g, url), undefined, undefined, target ? { target } : undefined);
    if (this.#store.rows("SELECT 1 FROM outbox WHERE idem = ?", idem).length === 0) return { ok: false };
    if (timer) (usedWell(this.#store, timer, "write"), usedWell(this.#store, timer, "lapse"));
    await this.#wakeBy(Date.now());
    return { ok: true };
  }

  // ------------------------------------------------------------------ tasks
  //
  // Kept in ./tasks. What is here is only what workers and connectors call.

  /** Called by a worker to report: see Tasks.event. */
  async taskEvent(taskId: string, seq: number, kind: WorkerEventKind, report: Record<string, unknown>): Promise<{ ok: boolean }> {
    if (!this.#store.rows("SELECT 1 FROM tasks WHERE id=? AND session_key=?",taskId,webSessionKey).length) return this.#tasks.event(taskId,seq,kind,report);
    return workSpan("brain.work.report",{"aoa.work.id":taskId,"aoa.event.seq":seq},()=>this.#tasks.event(taskId,seq,kind,report),span=>recordWorkSpan(this.#store,taskId,span));
  }

  /**
   * Called by a worker before it brings back anything it kept of a task that was given messages of
   * the conversation (its own, or those of work it goes on from): whether all of them still stand
   * as they were attached. See Tasks.materialStands.
   */
  async materialStands(taskId: string): Promise<"holds" | "gone"> {
    return this.#tasks.materialStands(taskId);
  }

  /** Whether this text quotes the code of an approval question that is open in this conversation: see Tasks.quotesOpenQuestion. */
  async quotesOpenQuestion(text: string, sessionKey: string): Promise<boolean> {
    return this.#tasks.quotesOpenQuestion(text, sessionKey);
  }

  /**
   * The people whose word counts in this run: humans who deliberately addressed the agent and who
   * belong here. In a repository, an account that is not linked to a tenant user is an outsider.
   */
  #deciders(runId: string): Principal[] {
    return this.#runSpeakers(runId)
      .filter(({ principal, source }) => this.#isDecider(principal, source))
      .map(({ principal }) => principal);
  }

  /**
   * Who may be changing the standing instructions in this run, or an error. The run must have been
   * started by members only: if a worker report, a CI event or any other untrusted text is in the
   * same batch, the model may be acting on that text rather than on the member's words.
   */
  #instructionEditors(runId: string): string[] {
    const speakers = this.#runSpeakers(runId);
    const principals = speakers.map(({ principal }) => principal);
    // A comment that was only let in as a reply to an approval question is not a request either.
    const replyOnly = this.#store.rows<{ data: string | null }>("SELECT data FROM inbox WHERE run_id = ?", runId).some((row) => row.data && JSON.parse(row.data).reply_only === true);
    if (principals.length === 0 || replyOnly || !speakers.every(({ principal, source }) => this.#isDecider(principal, source))) {
      throw new Error("instructions.md can only be changed in a run started solely by a person's request");
    }
    // What everyone here is told from now on is not changed on the word of someone known only by
    // an account they connected themselves: that says who they are, not what they may decide here.
    if (principals.some((each) => each.self_connected === true)) throw new Error("instructions.md can only be changed here by someone an operator has linked to this organisation; whoever asked is known here only by the GitHub account they connected themselves. Nothing was changed");
    return [...new Set(principals.map((p) => p.id))];
  }

  /**
   * Whether this person's word counts here: a person who deliberately addressed the agent, who is
   * a user of the tenant, and whose identity was established by a connector the deployment trusts
   * to establish it. What a connector outside that list says about who spoke is not relied on.
   */
  #isDecider(principal: Principal, source: string): boolean {
    return principal.kind === "human" && principal.explicit && principal.unlinked !== true && trusts(source);
  }

  #runSpeakers(runId: string): { principal: Principal; source: string }[] {
    return this.#store.rows<{ principal: string; source: string }>("SELECT principal, source FROM inbox WHERE run_id = ? ORDER BY id", runId).map((r) => ({ principal: JSON.parse(r.principal) as Principal, source: r.source }));
  }

  // ------------------------------------------------------------------ reads for connectors and admins

  /**
   * Records that something a person wrote (a comment, say) now stands at this revision, or is gone.
   * A message read from any other revision can no longer decide anything. `holder` identifies the
   * text of the revision. Revisions only move forward, so events delivered out of order end in the
   * same state; two different texts claiming the same revision leave nobody holding it.
   */
  async revise(subject: string, revision: number, deleted: boolean, holder = ""): Promise<void> {
    this.#revisions.revise(subject, revision, deleted, holder);
  }

  /** Records where this scope's messages go when an event does not say. Set by the first connector to reach it. */
  async setDefaultTarget(target: Target): Promise<void> {
    if (!this.#store.meta("default_target")) this.#store.setMeta("default_target", JSON.stringify(target));
  }

  async #taskOutputReadable(id: string) {
    return (await this.#tasks.guardsOf(id)).length === 0 && await this.#tasks.stands(id) === "holds";
  }

  async webWorks(page = 0) {
    const works = workOrder(listWorks(this.#store));
    const lastPage = Math.max(0, Math.ceil(works.length / WORK_PAGE_SIZE) - 1);
    const start = Math.min(page, lastPage) * WORK_PAGE_SIZE;
    // Only fetch worker grants for titles actually displayed in the sidebar or on this page.
    const visible = new Set([
      ...works.slice(0, WORK_PAGE_SIZE),
      ...works.slice(start, start + WORK_PAGE_SIZE),
    ]);
    await Promise.all([...visible].map(async (work) => {
      try {
        if (await this.#taskOutputReadable(work.id) && this.#tasks.materialAvailable(work.id)) {
          work.title = workTitle(this.#store, work.id, work.title);
        }
      } catch {
        // An unavailable worker leaves this item identified by the person's own request.
      }
    }));
    return works;
  }

  async webWork(id: string) {
    if (!workRow(this.#store, id)) return null;
    // This pilot shows worker output for unguarded work. Grant-dependent content is
    // withheld from the browser, including the contents of any approval question.
    const show = await this.#taskOutputReadable(id);
    const row = workRow(this.#store, id);
    return row ? workDetail(this.#store, row, show && this.#tasks.materialAvailable(id)) : null;
  }

  async webWorkNote(id: string, nonce: string, message: string) {
    const row = workRow(this.#store, id);
    if (!row) return "missing";
    if (["queued","dispatching","unconfirmed"].includes(row.status)) return "waiting";
    ensureWebTimeline(this.#store);
    const key = "web-note:" + nonce;
    this.#store.sql.exec("INSERT OR IGNORE INTO web_work_notes (id,task_id,text,at) VALUES (?,?,?,?)", key,id,message,Date.now());
    const entry = this.#store.rows<{task_id:string;text:string}>("SELECT task_id,text FROM web_work_notes WHERE id=?", key)[0];
    if (entry.task_id !== id || entry.text !== message) return "conflict";
    try {
      const receipt = await this.#tasks.tellFor(this.#store.scope().id,webSessionKey,key,id,message) as {ok:boolean};
      return receipt.ok ? "taken" : "closed";
    } catch {
      return "unconfirmed";
    }
  }

  async webWorkDecision(id: string, askId: string, option: "allow" | "deny") {
    if (!workRow(this.#store, id)) return "missing";
    const stopped = () => this.#store.stops.fenced("task",id);
    if (stopped()) return "stopped";
    const key = "decision:" + askId;
    const prior = () => this.#store.rows<{text:string}>("SELECT text FROM inbox WHERE source='web' AND source_id=?",key)[0];
    const same = (text:string) => text.startsWith(option === "allow" ? "approve " : "deny ");
    const previous = prior();
    if (previous) return same(previous.text) ? "accepted" : "stale";
    if ((await this.#tasks.guardsOf(id)).length || await this.#tasks.stands(id) !== "holds") return "stale";
    if (stopped()) return "stopped";
    const row = workRow(this.#store,id);
    const ask = row && decisionFor(row);
    if (!this.#tasks.materialAvailable(id) || !ask || ask.id !== askId || (option === "allow" && !ask.canApprove)) return "stale";
    // Like a channel card, record what the authenticated person actually chose. Tasks.answer
    // still judges delivery, question revision, actor and the worker's final receipt.
    await this.ingest({source:"web",source_id:key,kind:"message",session_key:webSessionKey,
      principal:{kind:"human",explicit:true,id:this.#store.scope().id},
      text:(option === "allow" ? "approve " : "deny ")+ask.code,
      data:{direct:true,card:true,question:ask.id}, reply_to:{connector:"web",address:{session:webSessionKey}}});
    if (stopped()) return "stopped";
    const kept=prior();
    return kept && same(kept.text) ? "accepted" : "stale";
  }

  // A private outbox row no longer holds the words of a delivered prompt. Only these
  // two reader-facing channels may reconstruct a still-open question at its original address.
  async #activePrompt(id: number, connector: "web" | "console"): Promise<string> {
    const query = () => this.#store.rows<{idem:string; ask:string|null; closed:string|null; guard:string|null; target:string; status:string}>(
      `SELECT idem,ask,closed,guard,target,status FROM outbox
       WHERE id=? AND private=1 AND json_extract(target,'$.connector')=?
         AND (idem GLOB 'ask:*' OR idem GLOB 'which:*')
         AND ((status='sent' AND text='') OR (?='console' AND idem GLOB 'which:*'))`, id, connector, connector,
    )[0];
    const row = query();
    if (!row) return "";
    const hidden = connector === "web" ? "此问题的详情已隐藏。" : "Private question details are no longer shown.";
    const scope = this.#store.scope();
    if ((row.status !== "sent" && row.status !== "pending") || row.closed || row.guard) return hidden;
    if (connector === "web" && (scope.kind !== "user" || JSON.parse(row.target).address?.session !== webSessionKey)) return hidden;
    if (row.idem.startsWith("which:")) {
      if (scope.kind === "chat" && connector === "console") return this.#requests.groupConsoleChoice(row.idem, row.target) ?? hidden;
      if (scope.kind !== "user") return hidden;
      const session = this.#store.rows<{id:string}>("SELECT id FROM sessions WHERE session_key=?", connector === "web" ? webSessionKey : "dm")[0];
      return (session && this.#requests.activeChoice(row.idem, session.id, scope.id)) ?? hidden;
    }
    const taskId = row.idem.slice(4, row.idem.lastIndexOf(":"));
    const active = () => this.#store.rows(
      `SELECT 1 FROM tasks WHERE id=? AND status='needs_input' AND json_extract(pending,'$.ask')=?
       AND (? != 'web' OR (requested_by=? AND session_key=?))`, taskId, row.idem, connector, scope.id, webSessionKey,
    ).length > 0;
    if (!row.ask || !active() || !this.#tasks.materialAvailable(taskId) || !await this.#taskOutputReadable(taskId)) return hidden;
    const fresh = query();
    return fresh?.ask && !fresh.closed && !fresh.guard && active() ? approvalPrompt(JSON.parse(fresh.ask)) : hidden;
  }

  async webHistory(direction: "after" | "before", cursor: number | null) {
    const page = webMessages(this.#store, direction, cursor);
    for (const message of page.messages) {
      if (message.author === "agent" && !message.text)
        message.text = await this.#activePrompt(Number(message.id.slice(2)), "web");
    }
    return page;
  }

  /** Identity consent cannot answer a different operational question in this private Feishu conversation. */
  hasPendingFeishuQuestion(tenant: string, who: ChatPerson, room:string, promptAt:number): boolean {
    const scope = this.#store.scope();
    if (scope.tenant !== tenant || scope.kind !== "user" || scope.id !== who.subject) return true;
    const key = privateSessionKey("feishu", { app_id: who.app, tenant_key: who.org }),
      now = Date.now();
    const inPrivateChat = `json_extract(target,'$.connector')='feishu' AND json_extract(target,'$.address.app_id')=?
      AND (json_extract(target,'$.address.chat_id')=? OR json_extract(target,'$.address.open_id')=?)`;
    // A free-form question or any later assistant post can make a bare reply belong to the conversation.
    const newer=this.#store.rows(`SELECT 1 FROM said a JOIN sessions s ON s.id=a.session_id WHERE s.session_key=? AND a.sent_at>=?
      UNION ALL SELECT 1 FROM outbox WHERE status='sent' AND sent_at>=? AND ${inPrivateChat} LIMIT 1`,key,promptAt,promptAt,who.app,room,who.subject);
    if(newer.length) return true;
    const open = this.#store.rows(
      `SELECT 1 FROM tasks WHERE session_key=? AND status='needs_input'
      UNION ALL SELECT 1 FROM continuations c JOIN sessions s ON s.id=c.session_id WHERE s.session_key=? AND c.status IN ('waiting','resuming') AND c.until>?
      UNION ALL SELECT 1 FROM github_low_questions WHERE session=? AND person=? AND decision IS NULL AND expires>?
      UNION ALL SELECT 1 FROM ci_proposals p JOIN tasks t ON t.id=p.task WHERE t.session_key=? AND p.state IN ('asking','open')
      UNION ALL SELECT 1 FROM (SELECT value FROM meta WHERE key GLOB 'reminder_confirm:*' AND json_valid(value)) m JOIN sessions s ON s.id=json_extract(m.value,'$.session_id')
        WHERE json_extract(m.value,'$.state')='asked' AND s.session_key=?
        AND json_extract(m.value,'$.setter')=? LIMIT 1`,
      key,
      key,
      now,
      key,
      who.subject,
      now,
      key,
      key,
      who.subject,
    );
    if (open.length) return true;
    // Delivered cards can still await a decision even if the link prompt was sent later.
    const cards = this.#store.rows<{ idem: string; source: string }>(
      `SELECT o.idem, q.source FROM (
         SELECT c.id AS idem, 'operation' AS source FROM github_operation_chats c
         WHERE c.session=? AND c.app=? AND c.org=? AND c.person=? AND c.expires>?
           AND NOT EXISTS (SELECT 1 FROM github_operation_chat_closed WHERE request=c.id)
           AND NOT EXISTS (SELECT 1 FROM outbox WHERE idem=c.id||':result')
         UNION ALL
         SELECT json_extract(value,'$.idem'), 'workflow' FROM meta
         WHERE key GLOB 'workflow-grant-prompt:*' AND json_valid(value) AND json_extract(value,'$.expires')>?
       ) q JOIN outbox o ON o.idem=q.idem WHERE o.status='sent' AND o.closed IS NULL AND ${inPrivateChat}`,
      key, who.app, who.org, who.subject, now, now, who.app, room, who.subject,
    );
    if (cards.some(({ idem, source }) => !this.#store.stops.fenced("outbox", idem) &&
      (source === "operation" || this.#workflows.recovery.deliverable(idem)))) return true;
    return (
      this.#store.rows("SELECT 1 FROM sqlite_master WHERE name='workflow_chat_previews'").length > 0 &&
      this.#store.rows(
        "SELECT 1 FROM workflow_chat_previews WHERE place=? AND closed=0 AND expires>? LIMIT 1",
        JSON.stringify([scopeName(scope), key]),
        now,
      ).length > 0
    );
  }

  /** A private system notice goes directly to this person's web outbox and starts no assistant turn. */
  async webIdentityNotice(tenant: string, person: string, id: string, text: string) {
    const scope = this.#store.scope();
    if (!linkingEnabled(this.env, tenant) || scope.kind !== "user" || scope.tenant !== tenant || scope.id !== person) return false;
    ensureWebTimeline(this.#store);
    this.#sayFixed(id, { connector: "web", address: { session: webSessionKey } }, text);
    await this.#wakeBy(Date.now());
    return true;
  }

  async webPost(id: string, text: string, replyTo?: string) {
    ensureWebTimeline(this.#store);
    const stored = () => this.#store.rows<{ id: number; text: string; reply: string | null }>("SELECT id, text, json_extract(data, '$.web_reply') AS reply FROM inbox WHERE source = 'web' AND source_id = ?", id)[0];
    const matches = (row: ReturnType<typeof stored>) => row?.text === text && row.reply === (replyTo ?? null);
    // A new input has its own queued turn. After coalescing, replay returns the main turn;
    // the original panel still reports "merged" and stops on it do not stop the main turn.
    const receipt = (row: ReturnType<typeof stored>) => {
      if (!row) return this.#store.turns ? { accepted: true as const, run: null } : { accepted: true as const };
      if (!matches(row)) return "conflict" as const;
      if (!this.#store.turns) return { accepted: true as const };
      const [{ turn_id }] = this.#store.rows<{ turn_id: string | null }>(
        "SELECT " + canonicalTurnIdSql("inbound", "?") + " AS turn_id", String(row.id),
      );
      return { accepted: true as const, run: turn_id ? { turn_id, scope: this.#store.scopeName() } : null };
    };
    const previous = stored();
    if (previous) return receipt(previous);
    const quote = replyTo && webQuote(this.#store, replyTo);
    if (replyTo && !quote) return "missing";
    await workSpan("brain.web.receive",{"aoa.message.id":id},()=>this.ingest({
      source: "web", source_id: id, kind: "message", session_key: webSessionKey,
      principal: { kind: "human", id: this.#store.scope().id, explicit: true }, text,
      data: { direct: true, ...(quote ? { web_reply: replyTo, replies_to: quote.subject, replied_directly: true, quote_preview: quote.text.slice(0, 500) } : {}) },
      reply_to: { connector: "web", address: { session: webSessionKey } },
    }),span=>recordWorkSpan(this.#store,id,span));
    // Ingest may await connector lookups before inserting. Compare the winning payload on a concurrent retry.
    return receipt(stored());
  }

  /**
   * Messages written since `afterId` and addressed to the named connector, for one whose clients
   * pull instead of being pushed to. A message addressed anywhere else is not theirs to read: what
   * the agent says to someone in another system stays in that system.
   */
  async outboxSince(connector: string, afterId: number, limit = 50): Promise<{ id: number; text: string; status: string; created_at: number }[]> {
    // A question withdrawn before it went out was never said to anyone, on any channel.
    const groupPull = connector === "console" && this.#store.scope().kind === "chat";
    const rows = this.#store.rows<{ id: number; text: string; status: string; created_at: number; group_choice: number }>(
      "SELECT id, text, status, created_at, (? AND private=1 AND idem GLOB 'which:*') AS group_choice FROM outbox WHERE id > ? AND json_extract(target, '$.connector') = ? AND status NOT IN ('withdrawn', 'reconciling', 'void', 'draft') AND NOT (status = 'pending' AND ask IS NOT NULL AND closed IS NOT NULL) ORDER BY id LIMIT ?",
      groupPull ? 1 : 0, afterId, connector, Math.min(limit, 200),
    );
    const messages = [];
    for (const {group_choice, ...row} of rows) {
      if (group_choice || (connector === "console" && !row.text && row.status === "sent"))
        row.text = await this.#activePrompt(row.id, "console");
      messages.push(row);
    }
    return messages;
  }

  /**
   * An operator lets go of what waits here and will never be worth doing.
   *
   * Notifications: those of one source and kind that wait in the conversations named, no later
   * than the event stock was taken at, and not addressed to the agent by anyone (a connector's
   * word that something happened, whoever caused it). So a person's message, what a request or a task waits to be told, and
   * anything that arrived since stock was taken all stay; asked twice, the second time drops
   * nothing. They are kept as dropped: a repeat of the same delivery is still a duplicate.
   *
   * Timers: those named, but for a task's own watch, are cancelled; and what any of them has
   * already put in line is dropped, whether the timer still runs or has ended since, so that none
   * of them starts another run.
   *
   * Only what waits: an event a run has taken up is that run's, and is finished by it. How many
   * were dropped is put on record, never what any of them said.
   */
  async drop(sessions: string[], timers: string[], which?: { source: string; kind: string; up_to: number }): Promise<{ events: number; timers: number; timer_events: number }> {
    return this.#store.transaction(() => {
      const events = !which
        ? 0
        : this.#store.rows(
            "UPDATE inbox SET status = 'dropped' WHERE status = 'pending' AND source = ? AND kind = ? AND id <= ? AND COALESCE(json_extract(principal, '$.explicit'), 0) != 1 AND session_key IN (SELECT value FROM json_each(?)) RETURNING id",
            which.source,
            which.kind,
            which.up_to,
            JSON.stringify(sessions),
          ).length;
      const cancelled = this.#store.rows<{ id: string }>("UPDATE timers SET status = 'cancelled' WHERE status IN ('active','paused') AND id IN (SELECT value FROM json_each(?)) AND (data IS NULL OR json_extract(data, '$.task_id') IS NULL) RETURNING id", JSON.stringify(timers)).map((each) => each.id);
      // What any of them has put in line, whether it still runs or has ended since (its last round, or its only one, is put in line as it ends).
      // (Not a task's own watch, whose word is of another kind and is the task's.)
      const fired = this.#store.rows("UPDATE inbox SET status = 'dropped' WHERE status = 'pending' AND source = 'timer' AND kind = 'timer' AND json_extract(principal, '$.id') IN (SELECT value FROM json_each(?)) RETURNING id", JSON.stringify(timers)).length;
      this.#store.audit("(operator)", "admin.dropped", { sessions, ...(which ?? {}), timers, events, cancelled: cancelled.length, timer_events: fired });
      return { events, timers: cancelled.length, timer_events: fired };
    });
  }

  /**
   * Timers by name, whatever has become of them: where each is, what it was set to do (its note,
   * which the agent wrote), and whether a person is on record as having asked for it. Not a
   * task's own watch.
   */
  async timersNamed(ids: string[], summary = false): Promise<Record<string, unknown>[]> {
    if (summary) {
      return this.#store.rows<{ id: string; status: string }>(
        "SELECT id,status FROM timers WHERE id IN (SELECT value FROM json_each(?)) AND (data IS NULL OR json_extract(data, '$.task_id') IS NULL) ORDER BY id",
        JSON.stringify(ids),
      ).map(({ id, status }) => ({ id, status, delegation: timerDelegationSummary(this.#store, id, status) }));
    }
    return this.#store
      .rows<{ id: string; status: string; session_key: string; note: string; every_s: number | null; due_at: number; created_at: number; data: string | null }>(
        "SELECT id, status, session_key, note, every_s, due_at, created_at, data FROM timers WHERE id IN (SELECT value FROM json_each(?)) AND (data IS NULL OR json_extract(data, '$.task_id') IS NULL) ORDER BY id",
        JSON.stringify(ids),
      )
      .map(({ data, ...each }) => ({ ...each, asked: typeof (JSON.parse(data ?? "{}") as { by?: unknown }).by === "string" }));
  }

  async inspect(): Promise<Record<string, unknown>> {
    const count = (table: string, where = "1") => this.#store.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)[0].n;
    // An address, turned into the kind of place it is before anything is shown of it; a word in its place (that there
    // is none, or how a timer's stands) is left as it is.
    const scope = this.#store.scope();
    const placed = <T extends { place?: unknown }>(row: T): T => {
      if (typeof row.place !== "string" || !row.place.startsWith("{")) return row;
      try {
        return { ...row, place: placeKind(scope, JSON.parse(row.place) as Target) };
      } catch {
        return { ...row, place: "unknown" };
      }
    };
    return {
      scope: this.#store.meta("scope"),
      ...(scope.kind === "repo" ? { ci_rounds: this.#store.rows("SELECT repo_id,number,head,state,version FROM ci_rounds ORDER BY updated DESC LIMIT 50") } : {}),
      alarm_at: await this.ctx.storage.getAlarm(),
      active_run: this.#runner.activeRun() ?? null,
      inbox: { pending: count("inbox", "status = 'pending'"), claimed: count("inbox", "status = 'claimed'"), done: count("inbox", "status = 'done'"), dead: count("inbox", "status = 'dead'"), dropped: count("inbox", "status = 'dropped'") },
      // What waits, by where and of what kind, and up to which event: what an operator takes stock by. No words.
      // (`not_addressed`: how many of them nobody addressed to the agent, which is as many as can be dropped.)
      // (`timer`: for what a timer put in line, the timer's name: what it is cancelled or let go of by.)
      waiting: this.#store.rows("SELECT session_key, source, kind, COUNT(*) AS events, SUM(COALESCE(json_extract(principal, '$.explicit'), 0) != 1) AS not_addressed, MAX(id) AS up_to, CASE WHEN source = 'timer' THEN json_extract(principal, '$.id') END AS timer FROM inbox WHERE status = 'pending' GROUP BY session_key, source, kind, timer ORDER BY events DESC LIMIT 500"),
      recent_events: this.#store.rows("SELECT id, source, kind, session_key, status, substr(text, 1, 160) AS text FROM inbox ORDER BY id DESC LIMIT 15"),
      // Updates of watched repositories (RFC #231): how many wait, are being judged, are queued, and were judged (told by
      // a message, or needing none); what judging spent today; and what was let go unjudged, by why. Counts only, never words.
      watch_updates: {
        waiting: count("watch_events", "status = 'pending'"),
        judging: count("watch_events", "status = 'judging'"),
        queued: count("watch_events", "status = 'queued'"),
        told: count("watch_told", "message_ref IS NOT NULL"),
        judged_without: count("watch_told", "message_ref IS NULL"),
        spent: this.#watch.spent(),
        let_go: Object.fromEntries(this.#store.rows<{ name: string; n: number }>("SELECT name, n FROM watch_counts").map((each) => [each.name, each.n])),
      },
      ...(teamWorkflowsEnabled(this.env)
        ? {
            workflow_ontology: {
              filter_skips: this.#store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_filter_skips'").length
                ? this.#store.rows<{ reason: string; n: number }>("SELECT reason, COUNT(*) AS n FROM workflow_filter_skips GROUP BY reason ORDER BY reason")
                : [],
              jobs: this.#store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_jobs'").length
                ? this.#store.rows<{ id: string; generation: number; cursor: number }>("SELECT id, generation, cursor FROM workflow_jobs")
                : [],
              definitions: this.#store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='team_workflows'").length
                ? this.#store.rows<{ id: string; state: string | null; pause_reason: string | null }>(
                    "SELECT id, json_extract(value,'$.active.state') AS state, json_extract(value,'$.pauseReason') AS pause_reason FROM team_workflows WHERE kind='definition'",
                  )
                : [],
              batches: this.#store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_batches'").length
                ? this.#store.rows<{ id: string; generation: number; state: string; steps: number; due: number }>(
                    "SELECT id, generation, state, steps, due FROM workflow_batches ORDER BY rowid DESC LIMIT 6",
                  )
                : [],
              usage: this.#store.rows<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_marks'").length
                ? this.#store.rows<{ binding: string; day: string; value: string }>(
                    "SELECT binding, key AS day, value FROM workflow_marks WHERE kind='usage' ORDER BY key DESC LIMIT 6",
                  )
                : [],
              ...(workflowOntologyEnabled(this.env) ? { mcp: this.#mcpWorkflows.inspect() } : {}),
            },
          }
        : {}),
      // What was heard where listening is on: whether it is, and how much is kept. Counts only, never words.
      listening: this.#side.state() ? { on: this.#side.state()!.on, gen: this.#side.state()!.gen, retention_ms: this.#side.state()!.retention_ms } : null,
      heard: this.#side.counts(),
      // What each recent message carries besides its words, by name only; and, where it was written as a reply, how much of what it replies to was found.
      recent_shapes: this.#store.rows(
        "SELECT id, run_id, (SELECT group_concat(key) FROM json_each(inbox.data)) AS data_keys, json_type(data, '$.quoted') AS quoted, json_type(data, '$.quoted.text') AS quoted_text, json_type(data, '$.quoted.replies_to') AS quoted_above, json_array_length(data, '$.chain') AS chain FROM inbox WHERE kind = 'message' ORDER BY id DESC LIMIT 8",
      ),
      // The shape of what the model was shown when it was last asked in each of the latest runs, noted then (see Runner.shapeOf): never what anyone said.
      shapes: this.#store.rows<{ id: string }>("SELECT id FROM runs ORDER BY started_at DESC LIMIT 3").map((each) => ({ run: each.id, ...(this.#runner.shapeOf(each.id) ?? { noted: false }) })),
      // Where things were said, by kind and never by which: the connector's name and one word of its own for the kind
      // of place (a chat, a reply to a message of it, a thread, a person's own chat, something for one person alone).
      // Of a run, its place ("nowhere" for one that has none; nothing for one from before places were kept, or of
      // automation with nowhere to answer); of work and of a timer, where it was asked for or set; of a message,
      // where it went. (See `placed`: the address itself goes no further than that.)
      runs: this.#store.rows(`SELECT id, status, entries, steps, input_tokens, output_tokens, started_at, ended_at, error, (SELECT COALESCE(p.target, 'nowhere') FROM run_place p WHERE p.run_id = runs.id) AS place FROM runs ORDER BY started_at DESC LIMIT 10`).map(placed),
      sessions: this.#store.rows("SELECT session_key, (SELECT COUNT(*) FROM items WHERE session_id = sessions.id) AS items FROM sessions"),
      memory: this.#store.rows("SELECT path, LENGTH(content) AS size FROM memory ORDER BY path"),
      timers: this.#store.rows(`SELECT id, due_at, every_s, status, substr(note, 1, 120) AS note, (SELECT CASE WHEN w.before = 1 THEN 'from before' WHEN w.before = 2 THEN 'to be set anew' ELSE COALESCE(w.target, 'nowhere') END FROM timer_where w WHERE w.timer_id = timers.id) AS place FROM timers ORDER BY due_at DESC LIMIT 10`).map(placed),
      tasks: this.#store.rows(`SELECT id, title, status, requested_by, last_progress, substr(result, 1, 300) AS result, COALESCE((SELECT w.target FROM task_where w WHERE w.task_id = tasks.id), 'nowhere') AS place FROM tasks ORDER BY created_at DESC LIMIT 10`).map(placed),
      // What was written after reading outside text is not shown here either, sent or not.
      outbox: this.#store.rows(`SELECT id, status, attempts, CASE WHEN private = 1 OR continuation IS NOT NULL THEN '' ELSE substr(text, 1, 200) END AS text, error, target AS place, substr(idem, 1, instr(idem || ':', ':') - 1) AS kind FROM outbox ORDER BY id DESC LIMIT 10`).map(placed),
      // What this scope's tenant may use, as the registry last gave it here (the defaults before it ever did).
      limits: (() => {
        try {
          return limitsFrom(JSON.parse(this.#store.meta("limits") ?? "null"));
        } catch {
          return limitsFrom(null);
        }
      })(),
      tokens_today: this.#runner.tokensToday(),
      control_tokens_today: Number(this.#store.meta("control_tokens:" + new Date().toISOString().slice(0,10)) ?? 0),
      health: {
        oldest_pending_age_ms: (() => {
          const oldest = this.#store.rows<{ at: number }>("SELECT MIN(received_at) AS at FROM inbox WHERE status IN ('pending', 'claimed')")[0]?.at;
          return oldest == null ? 0 : Date.now() - oldest;
        })(),
        dead_events: count("inbox", "status = 'dead'"),
        undeliverable_messages: count("outbox", "status = 'dead'"),
        unverified_messages: count("outbox", "status = 'unverified'"),
        lost_tasks: count("tasks", "status = 'lost'"),
        abandoned_runs: count("runs", "status = 'failed'"),
        // Wake-ups that failed one after another, and runs entered again and again that have not taken a step: something is stuck.
        failing_wakes: Number(this.#store.meta("wake_failures") ?? 0),
        runs_without_a_step: count("runs", "status = 'running' AND steps = 0 AND entries > 3"),
      },
      audit: this.#store.rows("SELECT at, actor, action, detail FROM audit ORDER BY id DESC LIMIT 20"),
      waits: this.#requests.waits(),
    };
  }

  async tickMcpWorkflows(forceAll = true) {
    const result = await this.#mcpWorkflows.due(Date.now(), forceAll);
    await this.#outbox.flush();
    await this.#rearm();
    return { ...result, mcp: this.#mcpWorkflows.inspect() };
  }

  async consoleMcpWorkflowCheckQuota(personId: string) {
    return this.#mcpWorkflows.checkWebModelQuota(personId);
  }

  async consoleMcpWorkflowList(tenant: string, viewerSubject: string, id?: string, isAdmin = false) {
    return this.#mcpWorkflows.consoleList(tenant, viewerSubject, id, isAdmin);
  }

  async consoleMcpWorkflowCreate(
    tenant: string,
    personId: string,
    draft: import("../ontology/mcp-workflow-types").McpWorkflowDraftInput,
  ) {
    // Ensure the user's private web timeline exists so scheduled workflow reports always have a session.
    ensureWebTimeline(this.#store);
    const res = await this.#mcpWorkflows.consoleCreateAndActivate({
      tenant,
      personId,
      sessionKey: webSessionKey,
      draft,
    });
    if (res.ok) await this.#rearm();
    return res;
  }

  async consoleMcpWorkflowDryRun(tenant: string, id: string) {
    return this.#mcpWorkflows.consoleDryRun(tenant, id);
  }

  async consoleMcpWorkflowRefine(
    tenant: string,
    viewerSubject: string,
    id: string,
    patchedDraft: import("../ontology/mcp-workflow-types").McpWorkflowDraftInput,
    isAdmin = false,
  ) {
    const res = await this.#mcpWorkflows.consoleRefine(tenant, viewerSubject, id, patchedDraft, isAdmin);
    if (res.ok) await this.#rearm();
    return res;
  }

  async consoleMcpWorkflowState(
    tenant: string,
    viewerSubject: string,
    id: string,
    action: "pause" | "resume" | "stop",
    isAdmin = false,
  ) {
    const res = await this.#mcpWorkflows.consoleSetState(tenant, viewerSubject, id, action, isAdmin);
    if (res.ok) await this.#rearm();
    return res;
  }

  async consoleMcpWorkflowResolveApproval(
    tenant: string,
    viewerSubject: string,
    workflowId: string,
    callId: string,
    decision: "allow" | "deny",
  ) {
    const res = await this.#mcpWorkflows.consoleResolveApproval(tenant, viewerSubject, workflowId, callId, decision);
    if (res.ok) await this.#outbox.flush();
    return res;
  }

  async readMemory(path: string): Promise<string | null> {
    return this.#store.rows<Row>("SELECT content FROM memory WHERE path = ?", path)[0]?.content ?? null;
  }

  // ------------------------------------------------------------------ helpers





}


export { messageText };
export { readDecision, readTiedDecision, wantsStanding } from "./approval";
