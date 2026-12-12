import { timerDetailRef, timerWindowSize } from "./timer-console-index";
import { IdentityTokenKeys } from "./person-links/oauth-keys";
import { migrateMembership } from "./person-links/membership";
import { IdentityRenewal, scheduledRenewal } from "./person-links/oauth-refresh";
import { canManageRole } from "./web/member-types";
import { recordVerifiedOrganization } from "./person-links/oauth-installation";
import { expireOAuthAttempts } from "./person-links/oauth-state";
import { IdentityOAuth } from "./person-links/oauth";
import { DirectoryReads } from "./channel-directory-read";
import type { DirectoryQuery } from "./channel-directory-pages";
import type { ConnectorViewer } from "./connector-viewer";
import { directoryPilot, directoryPilots } from "./channel-directory-config";
import { ChannelDirectoryIndex, type DirectoryChange } from "./channel-directory-index";
import { WorkflowEvents, type WorkflowEffect, type WorkflowFact } from "./workflow-events";
import { OntologyLinksStore } from "./ontology/links-store";
import { ExternalMcpStore, type ExternalMcpServerInput } from "./ontology/mcp-store";
import type { DeltaWatermark } from "../packages/workflow-ontology/src/delta-poller";
import type { RetrievalOptions } from "../packages/workflow-ontology/src/retrieval";
import type { LinkStatus, OnlineFeedbackEvent, OperationalRelation, ProposedLinkInput } from "./ontology/types";
import type { Entry } from "./connectors/declarations";
/**
 * The tenant registry: who the tenants are, which API key belongs to which tenant, and how external
 * identities (a GitHub App installation, a GitHub login) map onto them. One instance, named
 * "global". Everything tenant-wide that needs a single consistent answer lives here.
 */
import { DurableObject } from "cloudflare:workers";
import { parseScope, scopeName } from "./events";

import type { MemberChange } from "./web/member-types";
import { applyInvitations, manageMembers } from "./web/members";
import { LinkLookupUnavailable, liveChatName } from "./person-links/directory";
import { credentialCurrent, lookupRecord } from "./person-links/lookup-record";
import { decodeChat, linkingEnabled, type ChatPerson } from "./person-links/types";
import { problem, unavailable, type BrowserAction, type ChatAction, type LinkResponse } from "./person-links/flow-types";
import { isOn } from "./connectors/off";
import { PersonLinks } from "./person-links/store";
import { sendToPerson } from "./connectors/feishu-api";
import type { ViewerLink, WebIdentityResponse } from "./person-identity";
import { WEB_SCHEMA, SESSION_SECONDS, randomToken, digest, webViewer, claimOwner, pendingOwner } from "./web/accounts";
import { workflowOntologyEnabled, type Env } from "./env";
import type { Mentioned, Opened, SetterEvent, Update } from "./connectors/github-watch";
import { GithubGuidance, type RepoSetup, type GuidedFeature, type SetupRequester } from "./connectors/github-guidance";
import { guidanceEnabled, type Readiness } from "./connectors/github-capabilities";
import { forgetAppSetup } from "./connectors/github-app";
import { linkNotice } from "./connectors/link-notice";
import { giveBack, openForVisit } from "./connectors/link-token";
import { type Limits, MOST, changed, limitsFrom, overridesFrom } from "./limits";
import { DEFAULT_WORK_HOURS, type WorkHours, dueBy, validHours } from "./watch-hours";

/** The group receives only routing identifiers until the person's own read succeeds. */
function setterEvent(item: Opened | Update, installation: string, received_at: number, deadline: number): SetterEvent {
  const { repo, repo_id, kind, number } = item;
  const dest = { repo, repo_id, kind, number, installation, received_at, deadline };
  if ("opened_at" in item) return { ...dest, object_id: item.object_id, opened_at: item.opened_at };
  const material = item.material ?? (item.watch === "pr.review" ? /:(review:\d+)$/.exec(item.event_key)?.[1] : undefined);
  return { ...dest, watch: item.watch, aspect: item.aspect, event_key: item.event_key, at: item.at, ...(material ? { material } : {}) };
}
/** Which Doubao app a chat app's people are served with, and how a person is known to be the same on both sides. */
export interface DoubaoApp {
  chat_connector: string;
  chat_app_id: string;
  tenant: string;
  app_id: string;
  app_secret: string;
  match: "union_id" | "open_id";
  /** Names this pairing: changes whenever it is set again. */
  version: string;
}

export interface FeishuApp {
  /** Pinned by authenticated channel ingress; empty marks conflicting observations. */
  identity_org?: string | null;
  app_id: string;
  tenant: string;
  app_secret: string;
  encrypt_key: string | null;
  verification_token: string | null;
  /** The bot's own open_id, if known; used to tell an @ of this bot from an @ of another. */
  bot_open_id: string | null;
  token: string | null;
  token_expires_at: number | null;
  /** How this app's events reach us: Feishu calls our webhook, or we hold a connection open to Feishu. */
  transport: "webhook" | "long_connection";
  /**
   * 1 if a person's authorisation code for this app is exchanged at Feishu's older token endpoint.
   * Off unless an operator turns it on for this app. See TOKEN_V2 in connectors/feishu-docs.ts.
   */
  oauth_v2: number;
  /**
   * 1 if people are asked for `offline_access` too, so that their authorisation can be renewed
   * without them. Off unless an operator turns it on: the app must have that permission enabled
   * and published in Feishu first, or the consent page fails.
   */
  oauth_offline: number;
  /**
   * 1 if a person's documents may be read for them where several people talk (a group that is
   * the organisation's own), and answered there. Off unless an operator turns it on.
   */
  group_documents?: number;
  /** Counts every change of `group_documents`: what was read while it was on one time is not let out under another. */
  group_documents_gen?: number;
  /**
   * 1 if listening in a group (taking messages that do not mention the agent) may be turned on for
   * one of this app's chats. Off unless an operator turns it on: the app must hold Feishu's
   * permission to receive every message of a group first. Turning it off ends it in every chat.
   */
  ambient?: number;
  /** 1 if recording is turned on by itself in a group of the organisation's own as the bot is added to it (and, as this is set, in those it is in already that nobody decided for). */
  ambient_default?: number;
  /** 1 if turning recording on in a chat posts a card there saying so. Off unless an operator turns it on. */
  ambient_announce?: number;
  /** 1 if proactive replies are on in this app's recorded chats that were not set apart (the default). */
  ambient_speak?: number;
  /** The app's scope for proactive replies; null for the built-in one. */
  ambient_goal?: string | null;
}

/**
 * How proactive replies stand in one recorded chat, as in force now (see docs/design/proactive-reply.zh-CN.md §3):
 * read where they are used, never pushed. `since`: from when they are on in this generation (messages heard before
 * are not weighed); `goal`: the scope, null for the built-in one; `version`: changes with every change of any of it.
 */
export interface AmbientConfig {
  on: boolean;
  gen: number;
  speak: boolean;
  since: number;
  goal: string | null;
  version: string;
}

/** What a member's request about a chat's scope came to: what they asked, and whether it was done ("applied"), was no change ("kept"), or came too late ("stale"). */
export interface GoalDecision {
  /** Whose request it was. */
  person: string;
  action: "keep" | "default" | "set";
  goal: string | null;
  outcome: "applied" | "kept" | "stale";
  /** The scope in force as it was decided (null for the built-in one): what the group is told, whatever changed since. */
  shown: string | null;
}

/** The longest scope for proactive replies, in characters. */
export const AMBIENT_GOAL_MAX = 500;

/**
 * Listening in one chat: whether it is on, and its generation, which goes up with every turning on
 * and off. Messages taken under an earlier generation are not taken any more: the chat's Brain
 * goes by the latest it was told.
 */
export interface ChatAmbient {
  app_id: string;
  chat: string;
  tenant: string;
  on: boolean;
  gen: number;
  /** Who turned it on (a person's id, or "(operator)"), and when. */
  by: string | null;
  at: number | null;
  /** How long what was heard is kept, in ms. */
  retention_ms: number;
  /** Whether someone decided for the chat (turned it on or off); not where turning on was undone because the group could not be told. */
  decided: boolean;
  /** From enableChatAmbient: whether this very call turned it on (it was not on before). */
  fresh?: boolean;
  /** The generation under which the group was last told it is on (the card was sent), and under which its Brain last confirmed it emptied what it kept. */
  announced_gen: number;
  cleared_gen: number;
  /** The generation under which its Brain last confirmed it is on (with who was in the chat): turning on is done only then. */
  ready_gen: number;
  /** Goes up with every change of how it is set (how long what is heard is kept): its Brain takes the newest. */
  conf: number;
  /** Whether the group is told of this generation on a card: as the app was set when the generation was made. */
  announce: boolean;
}

/** How long what is heard in a chat is kept, unless whoever turns it on says otherwise; and the longest that may be said. */
export const AMBIENT_RETENTION_MS = 24 * 3_600_000;
export const AMBIENT_RETENTION_MAX_MS = 7 * 24 * 3_600_000;

export interface Tenant {
  id: string;
  name: string;
  created_at: number;
}

/** A slot nobody released is reclaimed after this long. */
const SLOT_TTL_MS = 3 * 60 * 60 * 1_000;

export class Registry extends DurableObject<Env> {
  #directory?: ChannelDirectoryIndex;
  #directoryReads?: DirectoryReads;
  #guidance?: GithubGuidance;
  get #setup() { return this.#guidance ??= new GithubGuidance(this.env, this.ctx.storage); }

  async status() {
    const version = this.env.VERSION?.id ?? null;
    if (!this.env.PERSON_IDENTITY_LINKING?.trim()) return {version};
    try {
      await IdentityTokenKeys.load(this.env);
    } catch {
      return {version, identity_token_keys: "unavailable"};
    }
    const sql = this.ctx.storage.sql;
    const unreadable = sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'").toArray().length &&
      sql.exec("SELECT 1 FROM person_oauth_credentials WHERE status='key_unavailable' LIMIT 1").toArray().length;
    return unreadable ? {version, identity_token_keys: "needs_recheck"} : {version};
  }

  async githubSetupSeen(target:RepoSetup) {
    return guidanceEnabled(this.env) && this.#setup.sql.exec("SELECT 1 FROM capability_uses WHERE tenant=? AND installation=? AND repo_id=? AND repo=? AND until=0 LIMIT 1",target.tenant,target.installation,target.id,target.repo).toArray().length>0;
  }

  async firstGithubUse(target: RepoSetup) {
    if (guidanceEnabled(this.env) && this.#setup.firstUse(target)) await this.#seeTo(Date.now());
  }

  /** The minute cron discovers installations that predate rollout without any incoming traffic. */
  async scheduleGithubSetup() {
    if (!guidanceEnabled(this.env)) return;
    this.#setup.enroll();
    await this.#setup.configuredSites();
    const next = this.#setup.next();
    if (next !== null) await this.#seeTo(next);
  }

  async githubSetupVersion(tenant:string, installation:string) {
    if (!guidanceEnabled(this.env)) return;
    this.#setup.install(tenant,installation);
    return this.#setup.version(tenant,installation);
  }

  // An aggregate for a verified workflow preview. Include only selected watch kinds. Incomplete
  // history (for example CI signals) is reported separately by the caller.
  recordWorkflowEffect(tenant: string, resource: number, installation: string, providerRef: string, cause: WorkflowEffect) {
    if (this.env.TEAM_WORKFLOWS === "dispatch") new WorkflowEvents(this.ctx.storage.sql).effect(tenant,resource,installation,providerRef,cause,Date.now());
  }
  async recordWorkflowEvent(tenant: string, fact: WorkflowFact) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch") return;
    const listeners = new WorkflowEvents(this.ctx.storage.sql).record(tenant, fact, Date.now());
    // Notification only accelerates the cursor read. A lost wake is recovered by the listener's alarm.
    this.ctx.waitUntil(Promise.allSettled(listeners.map(l => this.env.BRAIN.getByName(l.brain).workflowEventReady(fact.repository))));
  }
  readWorkflowEvents(tenant: string, resource: number, installation: string, brain: string, keys: string[], since: number, after: number) {
    if (this.env.TEAM_WORKFLOWS !== "dispatch" || !brain.startsWith(tenant + ":")) return [];
    return new WorkflowEvents(this.ctx.storage.sql).read(tenant,resource,installation,brain,keys,since,after);
  }
  upsertOntologyLinks(tenant: string, inputs: ProposedLinkInput[], rawSourceByCallId?: Record<string, string>) {
    if (!workflowOntologyEnabled(this.env)) return { accepted: [], rejected: [] };
    const map = rawSourceByCallId ? new Map(Object.entries(rawSourceByCallId)) : undefined;
    return new OntologyLinksStore(this.ctx.storage.sql).upsertProposed(tenant, inputs, Date.now(), map);
  }
  listOntologyLinks(tenant: string, filter?: { relation?: OperationalRelation; to?: string; from?: string; statuses?: LinkStatus[] }) {
    if (!workflowOntologyEnabled(this.env)) return [];
    return new OntologyLinksStore(this.ctx.storage.sql).list(tenant, filter);
  }
  recordOntologyFeedback(tenant: string, events: OnlineFeedbackEvent[]) {
    if (!workflowOntologyEnabled(this.env)) {
      return { totalObservations: 0, acceptedAsIsCount: 0, overrideOrFailureCount: 0, onlineAcceptRate: 1, staleLinksTriggered: [] };
    }
    return new OntologyLinksStore(this.ctx.storage.sql).recordFeedback(tenant, events);
  }
  registerExternalMcpServer(tenant: string, input: Omit<ExternalMcpServerInput, "tools"> & { tools?: any[] }) {
    if (!workflowOntologyEnabled(this.env)) return Promise.resolve({ error: "workflow ontology is disabled" });
    return new ExternalMcpStore(this.ctx.storage.sql).registerServer(tenant, input as ExternalMcpServerInput, Date.now());
  }
  listExternalMcpServers(tenant: string) {
    if (!workflowOntologyEnabled(this.env)) return [];
    return new ExternalMcpStore(this.ctx.storage.sql).listServers(tenant);
  }
  getExternalMcpServerInternalJson(tenant: string, id: string): string | null {
    if (!workflowOntologyEnabled(this.env)) return null;
    const found = new ExternalMcpStore(this.ctx.storage.sql).getServerInternal(tenant, id);
    return found ? JSON.stringify(found) : null;
  }
  deleteExternalMcpServer(tenant: string, id: string) {
    if (!workflowOntologyEnabled(this.env)) return false;
    return new ExternalMcpStore(this.ctx.storage.sql).deleteServer(tenant, id);
  }
  searchExternalMcpTools(tenant: string, query: string, options?: RetrievalOptions) {
    if (!workflowOntologyEnabled(this.env)) {
      return { query, totalIndexed: 0, matchedNamespaces: [], tools: [], estimatedTokens: 0 };
    }
    return new ExternalMcpStore(this.ctx.storage.sql).searchTools(tenant, query, options);
  }
  getExternalMcpToolTrust(tenant: string, serverId: string, toolName: string) {
    if (!workflowOntologyEnabled(this.env)) return undefined;
    return new ExternalMcpStore(this.ctx.storage.sql).getToolTrust(tenant, serverId, toolName);
  }
  recordExternalMcpToolApproval(tenant: string, serverId: string, toolName: string, pinnedDigest: string) {
    if (!workflowOntologyEnabled(this.env)) return { ok: false as const, error: "workflow ontology is disabled" };
    return new ExternalMcpStore(this.ctx.storage.sql).recordToolApproval(tenant, serverId, toolName, pinnedDigest, Date.now());
  }
  grantExternalMcpToolWaiver(tenant: string, serverId: string, toolName: string, pinnedDigest: string) {
    if (!workflowOntologyEnabled(this.env)) return { ok: false as const, error: "workflow ontology is disabled" };
    return new ExternalMcpStore(this.ctx.storage.sql).grantToolWaiver(tenant, serverId, toolName, pinnedDigest, Date.now());
  }
  relockExternalMcpTool(tenant: string, serverId: string, toolName: string, reason: string) {
    if (!workflowOntologyEnabled(this.env)) return;
    new ExternalMcpStore(this.ctx.storage.sql).relockTool(tenant, serverId, toolName, reason, Date.now());
  }
  getExternalMcpDeltaWatermark(tenant: string, pollId: string) {
    if (!workflowOntologyEnabled(this.env)) return undefined;
    return new ExternalMcpStore(this.ctx.storage.sql).getWatermark(tenant, pollId);
  }
  saveExternalMcpDeltaWatermark(tenant: string, pollId: string, serverId: string, toolName: string, watermark: DeltaWatermark, error?: string | null) {
    if (!workflowOntologyEnabled(this.env)) return;
    new ExternalMcpStore(this.ctx.storage.sql).saveWatermark(tenant, pollId, serverId, toolName, watermark, error);
  }

  workflowWatchVolume(tenant: string, repository: string, id: number, kinds: string[], windowMs: number) {
    const since = Date.now() - WATCH_KEPT_MS;
    return this.ctx.storage.sql.exec<{ samples: number; batches: number; first: number | null }>(
      `SELECT count(*) AS samples, count(DISTINCT CAST(received_at / ? AS INTEGER)) AS batches, min(received_at) AS first
       FROM watch_intake WHERE tenant=? AND repo_id=? AND received_at>=? AND json_extract(opened,'$.repo')=?
       AND coalesce(json_extract(opened,'$.watch'),json_extract(opened,'$.kind')) IN (SELECT value FROM json_each(?))`,
      Math.max(1, windowMs), tenant, id, since, repository, JSON.stringify(kinds)).one();
  }

  async githubSetupFor(target: RepoSetup, features: GuidedFeature[], requester?: SetupRequester) {
    if (!guidanceEnabled(this.env)) return {};
    await this.#seeTo(Date.now());
    return this.#setup.inspect(target, features, requester);
  }

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const startupDeadlines: number[] = [];
    ctx.storage.sql.exec(WEB_SCHEMA);
    if (!ctx.storage.sql.exec("SELECT 1 FROM pragma_table_info('web_members') WHERE name='grant_id'").toArray().length)
      ctx.storage.sql.exec("ALTER TABLE web_members ADD COLUMN grant_id TEXT");
    ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS tenants (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS connector_admins (tenant TEXT NOT NULL, issuer TEXT NOT NULL, realm TEXT NOT NULL, subject TEXT NOT NULL,
        PRIMARY KEY (tenant, issuer, realm, subject));
      CREATE TABLE IF NOT EXISTS workflow_locations (tenant TEXT, id TEXT, scope TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(tenant,id));
      CREATE INDEX IF NOT EXISTS workflow_places ON workflow_locations(tenant,retired,scope,id);
      CREATE TABLE IF NOT EXISTS grant_places (tenant TEXT, owner TEXT, scope TEXT, PRIMARY KEY(tenant,owner,scope));
      CREATE TABLE IF NOT EXISTS workflow_scanned_places (scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS console_timer_refs(tenant TEXT, ref TEXT, scope TEXT, timer TEXT, PRIMARY KEY(tenant,ref));
      CREATE TABLE IF NOT EXISTS console_timer_scanned(scope TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS console_timer_scan_failures(scope TEXT PRIMARY KEY, attempts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS console_timer_backfill(tenant TEXT PRIMARY KEY, due INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS console_timer_scan_progress(scope TEXT PRIMARY KEY, after_id TEXT NOT NULL, retry INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_stop_keys (tenant TEXT, actor TEXT, key TEXT, target TEXT NOT NULL, PRIMARY KEY(tenant,actor,key));
      CREATE TABLE IF NOT EXISTS api_keys (hash TEXT PRIMARY KEY, tenant TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS budget_waiters (tenant TEXT NOT NULL, scope TEXT NOT NULL, stamp TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY(tenant,scope));
      CREATE TABLE IF NOT EXISTS tenant_limits (tenant TEXT PRIMARY KEY, limits TEXT NOT NULL, updated_at INTEGER NOT NULL);
      -- What the branches sandbox work pushes to begin with, where a tenant says other than the default.
      CREATE TABLE IF NOT EXISTS tenant_branch_prefix (tenant TEXT PRIMARY KEY, prefix TEXT NOT NULL);
      -- Which conversations hold something made from a message (what a timer was given to do, RFC #228), by the message's
      -- name: where word of that message being taken back is to be told, wherever it was written.
      CREATE TABLE IF NOT EXISTS message_holders (subject TEXT NOT NULL, scope TEXT NOT NULL, present INTEGER NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (subject, scope));
      -- Messages taken back, by name, kept so that a conversation told of later as holding something made from one finds
      -- out then (see noteHolders): which comes first, the recall or the telling, ends the same.
      -- (Kept for good: a conversation may first say it holds something made from a message at any time after; see
      -- syncHolders. One small row for each message taken back.)
      CREATE TABLE IF NOT EXISTS message_recalled (subject TEXT PRIMARY KEY, at INTEGER NOT NULL);
      -- The newest settling of each conversation that said it no longer holds a message: no settling older than this is
      -- written down (it is told again, under a newer number), so nothing need be kept of each message no longer held.
      CREATE TABLE IF NOT EXISTS message_holders_floor (scope TEXT PRIMARY KEY, seq INTEGER NOT NULL);
      -- (Rows saying a conversation no longer holds a message are written by earlier versions only: found at a start by
      -- this, and folded into floors; see the end of this block.)
      CREATE INDEX IF NOT EXISTS message_holders_gone ON message_holders (scope) WHERE present = 0;
      CREATE TABLE IF NOT EXISTS github_installations (installation_id TEXT PRIMARY KEY, tenant TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS identities (
        tenant TEXT NOT NULL, provider TEXT NOT NULL, external_id TEXT NOT NULL, user_id TEXT NOT NULL,
        PRIMARY KEY (tenant, provider, external_id)
      );
      CREATE TABLE IF NOT EXISTS task_slots (task_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, taken_at INTEGER NOT NULL, until INTEGER);
      CREATE TABLE IF NOT EXISTS chat_repos (tenant TEXT NOT NULL, chat TEXT NOT NULL, repo TEXT NOT NULL, PRIMARY KEY (tenant, chat));
      -- The repositories a group chat may work on: several to a chat, each a link of its own with a
      -- name (version) that is never used again, so that one taken away and made anew is another.
      -- What was verified of the chat and the repository as it was made is kept with it, where it was.
      CREATE TABLE IF NOT EXISTS chat_repo_links (
        tenant TEXT NOT NULL, chat TEXT NOT NULL, repo TEXT NOT NULL, version TEXT NOT NULL, linked_at INTEGER NOT NULL,
        linked_by TEXT, repo_id INTEGER, installation TEXT, app_id TEXT, tenant_key TEXT,
        PRIMARY KEY (tenant, chat, repo)
      );
      CREATE TABLE IF NOT EXISTS doubao_apps (
        chat_app_id TEXT PRIMARY KEY, chat_connector TEXT NOT NULL, tenant TEXT NOT NULL, app_id TEXT NOT NULL, app_secret TEXT NOT NULL,
        match TEXT NOT NULL, version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS feishu_apps (
        app_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, app_secret TEXT NOT NULL, encrypt_key TEXT, verification_token TEXT,
        bot_open_id TEXT, token TEXT, token_expires_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS feishu_apps_removed (app_id TEXT PRIMARY KEY, tenant TEXT NOT NULL, at INTEGER NOT NULL);
      DROP TABLE IF EXISTS github_tokens;
      CREATE TABLE IF NOT EXISTS github_repos (repo TEXT PRIMARY KEY, tenant TEXT NOT NULL, secret TEXT);
      CREATE TABLE IF NOT EXISTS github_people (tenant TEXT NOT NULL, account TEXT NOT NULL, grant_name TEXT NOT NULL, PRIMARY KEY (tenant, account));
      CREATE INDEX IF NOT EXISTS github_people_account ON github_people (account);
      CREATE TABLE IF NOT EXISTS scopes (name TEXT PRIMARY KEY, tenant TEXT NOT NULL, kind TEXT NOT NULL, first_at INTEGER NOT NULL, noted_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS scope_directory_tenant ON scopes(tenant,name);
      CREATE TABLE IF NOT EXISTS tenant_usage (tenant TEXT NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL, PRIMARY KEY (tenant, day));
    `);
    ctx.storage.transactionSync(() => {
      if (this.#addColumn("console_timer_scan_failures", "first_failed_at INTEGER")) {
        // Earlier versions treated three short failures as a completed scan. Give those owners a full retry window.
        ctx.storage.sql.exec("DELETE FROM console_timer_scanned WHERE scope IN (SELECT scope FROM console_timer_scan_failures)");
      }
      this.#addColumn("console_timer_scan_failures", "abandoned_at INTEGER");
      this.#addColumn("console_timer_scan_failures", "last_recovery_at INTEGER");
    });
    // Rows saying a conversation no longer holds a message (written by an earlier version, also one run again between
    // two starts of this) become its floor: looked for at each start by the index on them alone, and folded, all or
    // nothing, only where there are any.
    if (ctx.storage.sql.exec("SELECT 1 FROM message_holders WHERE present = 0 LIMIT 1").toArray().length > 0) {
      ctx.storage.transactionSync(() => {
        ctx.storage.sql.exec("INSERT INTO message_holders_floor (scope, seq) SELECT scope, MAX(seq) FROM message_holders WHERE present = 0 GROUP BY scope ON CONFLICT (scope) DO UPDATE SET seq = MAX(message_holders_floor.seq, excluded.seq)");
        ctx.storage.sql.exec("DELETE FROM message_holders WHERE present = 0");
      });
    }
    this.#addColumn("github_repos", "secret TEXT");
    // Links kept from when a chat had one repository are links like any other from now on. The rows
    // they were kept in are left (and a link taken away here is taken from there too), so that an
    // earlier version of this code, brought back, finds what there is. And what that version does
    // while it runs is taken up when this one is back, with nothing of it lost in between. To tell:
    // each such row is marked with the link it stands for here, and the mark does not outlast
    // anything that version does to the row (a row it makes has none; one it changes loses it);
    // and whatever it takes away, or puts another in place of, is noted as it does (the triggers
    // are in the database, and fire whoever writes).
    this.#addColumn("chat_repos", "link TEXT");
    const sql = ctx.storage.sql;
    sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_repos_gone (tenant TEXT NOT NULL, chat TEXT NOT NULL, repo TEXT NOT NULL);
      DROP TRIGGER IF EXISTS chat_repos_changed;
      CREATE TRIGGER IF NOT EXISTS chat_repos_replaced AFTER UPDATE OF repo ON chat_repos BEGIN
        UPDATE chat_repos SET link = NULL WHERE tenant = NEW.tenant AND chat = NEW.chat;
        INSERT INTO chat_repos_gone (tenant, chat, repo) VALUES (OLD.tenant, OLD.chat, OLD.repo);
      END;
      CREATE TRIGGER IF NOT EXISTS chat_repos_removed AFTER DELETE ON chat_repos BEGIN
        INSERT INTO chat_repos_gone (tenant, chat, repo) VALUES (OLD.tenant, OLD.chat, OLD.repo);
      END;
    `);
    // What it took away is gone here, however the link was made (also one made here, which it had made again first).
    sql.exec("DELETE FROM chat_repo_links WHERE EXISTS (SELECT 1 FROM chat_repos_gone gone WHERE gone.tenant = chat_repo_links.tenant AND gone.chat = chat_repo_links.chat AND gone.repo = chat_repo_links.repo)");
    sql.exec("DELETE FROM chat_repos_gone");
    for (const old of sql.exec<{ tenant: string; chat: string; repo: string; link: string | null }>("SELECT tenant, chat, repo, link FROM chat_repos").toArray()) {
      const there = sql.exec<{ version: string }>("SELECT version FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", old.tenant, old.chat, old.repo).toArray()[0];
      // Still the link it was marked with: nothing was done to it.
      if (old.link !== null && there?.version === old.link) continue;
      // Made there, or made again there: a link of its own here, never the one there was, so that
      // nothing done under that one is gone on from. (No more to a chat than there may be: one too
      // many is not taken up, now or later. Its row goes, so that it is not a link some day when
      // there is room, which nobody would have asked for then; it is to be made again here.)
      if (there) sql.exec("DELETE FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", old.tenant, old.chat, old.repo);
      else if (sql.exec("SELECT 1 FROM chat_repo_links WHERE tenant = ? AND chat = ?", old.tenant, old.chat).toArray().length >= MAX_CHAT_REPOS) {
        sql.exec("DELETE FROM chat_repos WHERE tenant = ? AND chat = ?", old.tenant, old.chat);
        continue;
      }
      const version = crypto.randomUUID();
      sql.exec("INSERT INTO chat_repo_links (tenant, chat, repo, version, linked_at) VALUES (?, ?, ?, ?, 0)", old.tenant, old.chat, old.repo, version);
      sql.exec("UPDATE chat_repos SET link = ? WHERE tenant = ? AND chat = ?", version, old.tenant, old.chat);
    }
    sql.exec("DELETE FROM chat_repos_gone");
    // Invitations to link a chat to a repository (or to take such a link away), which whoever
    // administers the repository confirms in a browser; and each opening of one in a browser, with
    // what is kept of it for the few minutes between their signing in and their confirming.
    sql.exec(`
      CREATE TABLE IF NOT EXISTS chat_link_invitations (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, tenant TEXT NOT NULL, chat TEXT NOT NULL, repo TEXT NOT NULL,
        app_id TEXT NOT NULL, tenant_key TEXT NOT NULL, created_at INTEGER NOT NULL, until INTEGER NOT NULL,
        settled_at INTEGER, settled_by TEXT, outcome TEXT, version TEXT, chat_name TEXT, link_version TEXT
      );
      CREATE TABLE IF NOT EXISTS chat_link_visits (
        visit TEXT PRIMARY KEY, invitation TEXT NOT NULL, verifier TEXT NOT NULL, created_at INTEGER NOT NULL,
        stage TEXT NOT NULL, confirm TEXT, account TEXT, repo_id INTEGER, browser TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chat_link_tokens (
        visit TEXT PRIMARY KEY, token TEXT NOT NULL, give_back_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0
      );
    `);
    // Where in the chat an invitation was asked for (so that what came of it can be said there), and
    // when what came of it is next to be told to the chat's Brain (nothing once it has been).
    this.#addColumn("chat_link_invitations", "session_key TEXT");
    this.#addColumn("chat_link_invitations", "tell_at INTEGER");
    this.#addColumn("chat_link_invitations", "tell_tries INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("chat_link_visits", "claim TEXT");
    // The word of the button on an invitation's card (it names the invitation, to whoever presses), and
    // the repository by GitHub's number as it was when the invitation was made, where that was known.
    this.#addColumn("chat_link_invitations", "press TEXT");
    this.#addColumn("chat_link_invitations", "repo_id INTEGER");
    // Which binding of an account to a person a note is of: a later note of the same account and person is another one.
    migrateMembership(ctx.storage);
    this.#addColumn("github_people", "binding TEXT");
    // And under which giving of the person's authorisation, by their grant's own count of them, it was made.
    this.#addColumn("github_people", "generation INTEGER");
    this.#addColumn("github_people", "console_ref TEXT");
    this.ctx.storage.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS github_people_ref ON github_people(tenant, console_ref)");
    // An existing binding needs the same opaque reference on every subsequent read.
    this.ctx.storage.sql.exec("UPDATE github_people SET console_ref=lower(hex(randomblob(16))) WHERE console_ref IS NULL");
    this.#addColumn("task_slots", "until INTEGER");
    this.#addColumn("task_slots", "lease TEXT");
    // Takings that were given back, by their lease: so that an asking for one of them that arrives late takes nothing.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS leases_returned (lease TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    this.#addColumn("feishu_apps", "transport TEXT NOT NULL DEFAULT 'webhook'");
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_links'").toArray().length)
      PersonLinks.migrateOAuth(ctx.storage.sql);
    // Pre-renewal credentials used issued for their original consent time; preserve that fence across rotations.
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'").toArray().length &&
        this.#addColumn("person_oauth_credentials","authorized INTEGER"))
      ctx.storage.sql.exec("UPDATE person_oauth_credentials SET authorized=issued WHERE authorized IS NULL");
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'").toArray().length) {
      if (ctx.storage.sql.exec("SELECT 1 FROM person_oauth_credentials WHERE status='quarantined' LIMIT 1").toArray().length) {
        ctx.storage.transactionSync(()=>this.#links.releaseQuarantined());
        startupDeadlines.push(Date.now());
      }
      ctx.storage.sql.exec("UPDATE person_oauth_credentials SET due=issued+86400000 WHERE status IN ('active','pending') AND due>issued+86400000");
      const next = ctx.storage.sql.exec<{at:number|null}>(`SELECT min(due) AS at FROM person_oauth_credentials WHERE ${scheduledRenewal} AND tenant IN (SELECT value FROM json_each(?))`, JSON.stringify((env.PERSON_IDENTITY_LINKING ?? "").split(/[\s,]+/))).one().at;
      if (next !== null && isOn(env,"feishu")) startupDeadlines.push(next);
    }
    this.#addColumn("feishu_apps", "identity_org TEXT");
    this.#addColumn("feishu_apps", "identity_org_checked INTEGER NOT NULL DEFAULT 0");
    if (env.PERSON_IDENTITY_LINKING?.trim()) ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS person_oauth_attempts (
      id TEXT PRIMARY KEY, state_hash TEXT UNIQUE NOT NULL, tenant TEXT NOT NULL, web TEXT NOT NULL,
      session TEXT NOT NULL, app TEXT NOT NULL, org TEXT NOT NULL, verifier TEXT, expires INTEGER NOT NULL,
      UNIQUE(tenant,web));
      CREATE INDEX IF NOT EXISTS person_oauth_attempt_expiry ON person_oauth_attempts(expires)`);
    if (ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_attempts'").toArray().length) {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS person_oauth_withdrawals(tenant TEXT NOT NULL, chat TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(tenant,chat))");
      this.#addColumn("person_oauth_attempts", "avatar TEXT");
      this.#addColumn("person_oauth_attempts", "second_name TEXT");
      const next=expireOAuthAttempts(ctx.storage.sql,Date.now());
      if (next !== null) startupDeadlines.push(next);
    }
    ctx.storage.sql.exec("DROP TRIGGER IF EXISTS person_oauth_org_changed");
    this.#addColumn("feishu_apps", "oauth_v2 INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "oauth_offline INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "group_documents INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "group_documents_gen INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "ambient INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "ambient_default INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("feishu_apps", "ambient_announce INTEGER NOT NULL DEFAULT 0");
    // The word on the button of a card that announced recording in a chat: it names the chat, to
    // whoever presses it, and nothing else.
    // Listening in a chat. A row stays once made, with its generation, so that one turned off and on
    // again never comes back under a generation it had before.
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS chat_ambient (
      app_id TEXT NOT NULL, chat TEXT NOT NULL, tenant TEXT NOT NULL, on_ INTEGER NOT NULL, gen INTEGER NOT NULL,
      by_ TEXT, at INTEGER, retention_ms INTEGER NOT NULL, PRIMARY KEY (app_id, chat))`);
    this.#addColumn("chat_ambient", "decided INTEGER NOT NULL DEFAULT 1");
    this.#addColumn("chat_ambient", "announced_gen INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("chat_ambient", "cleared_gen INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("chat_ambient", "ready_gen INTEGER NOT NULL DEFAULT 0");
    this.#addColumn("chat_ambient", "conf INTEGER NOT NULL DEFAULT 0");
    // (1 for every generation from before the setting, all of which were announced on a card; each made since names it.)
    this.#addColumn("chat_ambient", "announce INTEGER NOT NULL DEFAULT 1");
    // Proactive replies (#165 step 2): on by default for every app; set apart per chat (null: as the app has it).
    this.#addColumn("feishu_apps", "ambient_speak INTEGER NOT NULL DEFAULT 1");
    this.#addColumn("feishu_apps", "ambient_goal TEXT");
    this.#addColumn("chat_ambient", "speak INTEGER");
    // (For chats there before this, from now: nothing heard before it is weighed.)
    if (this.#addColumn("chat_ambient", "speak_since INTEGER")) this.ctx.storage.sql.exec("UPDATE chat_ambient SET speak_since = ?", Date.now());
    this.#addColumn("chat_ambient", "goal TEXT");
    this.#addColumn("chat_ambient", "speak_conf INTEGER NOT NULL DEFAULT 0");
    // What was decided of a member's request about a chat's scope, by the message it was made in, with what it was
    // decided against: made once, and only ever answered from again (see decideChatGoal).
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS ambient_goal_decisions (app_id TEXT NOT NULL, message_id TEXT NOT NULL, chat TEXT NOT NULL, person TEXT NOT NULL, action TEXT NOT NULL, goal TEXT, outcome TEXT NOT NULL, shown TEXT, at INTEGER NOT NULL, PRIMARY KEY (app_id, message_id))");
    // Where a link's repository number came from (RFC #201 §2b): "verified", as GitHub bore it out when the link was
    // made (every link that had one before this); "inferred", worked out later for watching. Only a verified one lets
    // whoever administers the repository take the link away by themselves.
    this.#addColumn("chat_repo_links", "repo_id_source TEXT");
    this.ctx.storage.sql.exec("UPDATE chat_repo_links SET repo_id_source = 'verified' WHERE repo_id IS NOT NULL AND repo_id_source IS NULL");
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS repo_id_fills (tenant TEXT NOT NULL, chat TEXT NOT NULL, repo TEXT NOT NULL, version TEXT NOT NULL, repo_id INTEGER NOT NULL, evidence TEXT NOT NULL, at INTEGER NOT NULL)");
    // A chat watching a repository for what is opened there (RFC #201): one row for each kind, each with when it
    // began. One that ended by itself stays, with why; one taken away is gone.
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS ci_tickets(id TEXT PRIMARY KEY, spec TEXT NOT NULL, expires INTEGER NOT NULL, confirmed INTEGER)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS ci_visits(id TEXT PRIMARY KEY,ticket TEXT NOT NULL,browser TEXT NOT NULL,verifier TEXT NOT NULL,confirm TEXT,stage TEXT NOT NULL,expires INTEGER NOT NULL)",
    );
    this.ctx.storage.sql.exec(
      "CREATE TABLE IF NOT EXISTS ci_card_questions(tenant TEXT NOT NULL, app TEXT NOT NULL, receipt TEXT NOT NULL, org TEXT NOT NULL, scope TEXT NOT NULL, person TEXT NOT NULL, brain TEXT NOT NULL, proposal TEXT NOT NULL, PRIMARY KEY(tenant,app,receipt))",
    );
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ci_destinations (
      tenant TEXT NOT NULL, repo_id INTEGER NOT NULL, number INTEGER NOT NULL, place TEXT NOT NULL,
      requester TEXT NOT NULL, dest TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY(tenant,repo_id,number,place,requester))`);
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS chat_repo_watches (
      tenant TEXT NOT NULL, chat TEXT NOT NULL, connector TEXT NOT NULL, app_id TEXT NOT NULL, tenant_key TEXT,
      repo_id INTEGER NOT NULL, repo TEXT NOT NULL, kind TEXT NOT NULL, enabled_at INTEGER NOT NULL, by_ TEXT NOT NULL,
      status TEXT NOT NULL, ended_reason TEXT, ended_at INTEGER, PRIMARY KEY (tenant, chat, repo_id, kind))`);
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS chat_repo_watchers_by_kind ON chat_repo_watches (tenant, repo_id, kind, status, chat)");
    // What was opened, kept as GitHub's word for it came, and handed on to each watching chat page by page from
    // `cursor` (the last chat handed, by its id); each chat's handing kept by itself until its Brain has it.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_intake (key TEXT PRIMARY KEY, tenant TEXT NOT NULL, repo_id INTEGER NOT NULL, opened TEXT NOT NULL, received_at INTEGER NOT NULL, cursor TEXT NOT NULL DEFAULT '', done INTEGER NOT NULL DEFAULT 0)");
    // What a repository's own webhook said, the last time GitHub pinged it, of which events it is sent, and when.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS github_repo_pings (repo TEXT PRIMARY KEY, events TEXT NOT NULL, active INTEGER NOT NULL, at INTEGER NOT NULL)");
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_handoffs (key TEXT NOT NULL, chat TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, PRIMARY KEY (key, chat))");
    // A watch waiting for GitHub's events to be turned on (#223) is its own row, status 'waiting': on which installation,
    // what is missing (`gap`), who can turn it on (`who`), which of that the chat was told (`told`), and until when.
    // Each row has an id of its own, made new each time a watch is made (`watch_id`): what is said of one is said of it alone.
    this.#addColumn("chat_repo_watches", "watch_id TEXT");
    this.#addColumn("chat_repo_watches", "installation TEXT");
    this.#addColumn("chat_repo_watches", "gap TEXT");
    this.#addColumn("chat_repo_watches", "who TEXT");
    this.#addColumn("chat_repo_watches", "told TEXT");
    this.#addColumn("chat_repo_watches", "until INTEGER");
    // (The operator's card a waiting row is counted on, where whoever runs the service is to turn on what it lacks.)
    this.#addColumn("chat_repo_watches", "card TEXT");
    this.ctx.storage.sql.exec("UPDATE chat_repo_watches SET watch_id = lower(hex(randomblob(16))) WHERE watch_id IS NULL");
    // The tool calls a watch was asked for in: the same call made again is known (and does not lengthen a wait).
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_calls (tenant TEXT NOT NULL, chat TEXT NOT NULL, call TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (tenant, chat, call))");
    // Each kind of update a chat is told of (RFC #231) is a watch row of its own, kind "issue.comment" and so on: waiting
    // for its GitHub events, said and started by itself, as any kind (#223). Watches made before there were updates are
    // given theirs once (on by default, §8), by the same rule as a watch set now: see #updateChecks.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_update_checks (tenant TEXT NOT NULL, chat TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant, chat))");
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS registry_flags (name TEXT PRIMARY KEY)");
    // Repositories whose kinds of update someone in the chat chose (by setting the watch since there were updates): never given theirs by default.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_updates_chosen (tenant TEXT NOT NULL, chat TEXT NOT NULL, repo_id INTEGER NOT NULL, PRIMARY KEY (tenant, chat, repo_id))");
    if (this.ctx.storage.sql.exec("SELECT 1 FROM registry_flags WHERE name = 'watch_updates_given'").toArray().length === 0) {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO watch_update_checks (tenant, chat) SELECT DISTINCT tenant, chat FROM chat_repo_watches WHERE status = 'active' AND kind IN ('issue', 'pr')");
      this.ctx.storage.sql.exec("INSERT INTO registry_flags (name) VALUES ('watch_updates_given')");
      // (Seen to by the alarm: woken for it, if nothing else wakes it first.)
      if (this.ctx.storage.sql.exec("SELECT 1 FROM watch_update_checks LIMIT 1").toArray().length > 0) void this.ctx.storage.getAlarm().then((at) => (at === null ? this.ctx.storage.setAlarm(Date.now() + 5_000) : undefined));
    }
    // What is taken in for the chats that watch a repository: what was opened, or an update (RFC #231).
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS setter_routes (tenant TEXT NOT NULL, chat TEXT NOT NULL, version TEXT NOT NULL, repo_id INTEGER NOT NULL, installation TEXT NOT NULL, kinds TEXT NOT NULL, since INTEGER NOT NULL, PRIMARY KEY (tenant, chat, version));
      CREATE INDEX IF NOT EXISTS setter_routes_by_repo ON setter_routes (tenant, repo_id, installation, chat);
      CREATE TABLE IF NOT EXISTS watch_routes (key TEXT NOT NULL, chat TEXT NOT NULL, versions TEXT, PRIMARY KEY (key,chat));`);
    this.#addColumn("watch_intake", "what TEXT NOT NULL DEFAULT 'opened'");
    // A tenant's working hours, within which updates are said (RFC #231 §8): none kept is the default.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS tenant_watch_hours (tenant TEXT PRIMARY KEY, hours TEXT NOT NULL)");
    // What is to be said in a chat of a watch's state (waiting, started, more, over, not set), kept in the step that
    // changed the state, with where to say it and which watches it is of; handed to the chat's Brain until it has it.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS watch_notices (id TEXT PRIMARY KEY, tenant TEXT NOT NULL, chat TEXT NOT NULL, connector TEXT NOT NULL, app_id TEXT NOT NULL, repo_id INTEGER NOT NULL, repo TEXT NOT NULL, what TEXT NOT NULL, detail TEXT NOT NULL, watch_ids TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL)");
    // Each installation some watch waits on: how it stood at the last look, and when it is looked at next.
    // (`prompted`: the next look was brought forward by GitHub's word, not reached by the time: it does not step the back-off on.)
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS installation_checks (installation TEXT PRIMARY KEY, state TEXT NOT NULL, checked_at INTEGER NOT NULL, next_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, prompted INTEGER NOT NULL DEFAULT 0)");
    // GitHub's deliveries of what changed for an installation, by their id, for a day: one delivered again is not looked at again.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS github_deliveries (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    // Whom of whoever runs this service a card is put before when the App itself lacks something (may be nobody).
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS operator_contacts (connector TEXT NOT NULL, app_id TEXT NOT NULL, open_id TEXT NOT NULL, PRIMARY KEY (connector, app_id, open_id))");
    // One card for each gap of the App and each contact: whether it went, its message, and how many chats it said waited.
    this.ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS setup_cards (gap TEXT NOT NULL, contact TEXT NOT NULL, state TEXT NOT NULL, message_id TEXT, shown TEXT NOT NULL DEFAULT '', started INTEGER NOT NULL DEFAULT 0, tries INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, made INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (gap, contact))");
    if (directoryPilots(env).size) {
      this.#directory = new ChannelDirectoryIndex(ctx.storage);
      const next = this.#directoryNext();
      if (next !== null) startupDeadlines.push(Math.max(next, Date.now() + 1000));
    }
    // Independent getAlarm/setAlarm pairs could overwrite an earlier startup deadline.
    if (startupDeadlines.length) ctx.waitUntil(this.#seeTo(Math.max(Date.now(), Math.min(...startupDeadlines))));
  }

  /** Adds a column to a table made by an earlier deploy. A no-op once it exists. Whether it was added now. */
  #addColumn(table: string, column: string): boolean {
    const columns = this.ctx.storage.sql.exec<{ name: string }>(`PRAGMA table_info(${table})`).toArray().map((c) => c.name);
    if (columns.includes(column.split(" ")[0])) return false;
    this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column}`);
    return true;
  }

  /** Creates the tenant if needed and issues a new API key. The key is returned once and not stored. */
  /**
   * A scope says that it is there: by its name, when something comes to it. Kept for an operator
   * to ask which scopes there are, which nothing else can tell (a Brain is found by its name and
   * by nothing else). Only the name and when: nothing of what is in the scope.
   */
  async noteScope(name: string): Promise<void> {
    const [tenant, kind] = name.split(":");
    if (!tenant || !kind || name.length > 500) return;
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT INTO scopes (name, tenant, kind, first_at, noted_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET noted_at = excluded.noted_at", name, tenant, kind, now, now);
    // A normal heartbeat can reopen an abandoned scan. Keep the outage visible through every page.
    const recovering = this.ctx.storage.transactionSync(() => {
      const claimed = sql.exec(`UPDATE console_timer_scan_failures SET last_recovery_at=?
        WHERE scope=? AND abandoned_at IS NOT NULL AND (last_recovery_at IS NULL OR last_recovery_at<=?)
          AND EXISTS (SELECT 1 FROM console_timer_scanned WHERE scope=?)`,now,name,now-3_600_000,name).rowsWritten;
      if (claimed) {
        sql.exec("DELETE FROM console_timer_scanned WHERE scope=?",name);
        sql.exec("INSERT INTO console_timer_backfill VALUES(?,?) ON CONFLICT(tenant) DO UPDATE SET due=min(due,excluded.due)",tenant,now+1000);
      }
      return claimed > 0;
    });
    if (recovering || (this.#directory && directoryPilot(this.env,tenant) && this.#directory.pending(tenant,1).length))
      await this.#seeTo(now + 1_000);
  }

  async consoleTimerPlace(viewer:ConnectorViewer,scope:string,origin:string,name:string) {
    const pilot=directoryPilot(this.env,viewer.tenant);
    if (!pilot || pilot.mode!=="read" || !this.#directory || parseScope(scope).tenant!==viewer.tenant) return;
    this.#directoryReads ??= new DirectoryReads(this.env,this.#directory);
    return this.#directoryReads.timerPlace(viewer,scope,origin,name,pilot);
  }
  async readDirectory(viewer:ConnectorViewer, web:boolean, query:DirectoryQuery) {
    const pilot=directoryPilot(this.env,viewer.tenant);
    if (!pilot || pilot.mode!=="read" || !this.#directory) return {status:404 as const,body:{error:"unavailable"}};
    this.#directoryReads ??= new DirectoryReads(this.env,this.#directory,(t,g)=>this.#renew.current(t,g));
    return this.#directoryReads.read(viewer,web,query,pilot);
  }

  async publishDirectory(owner: string, changes: DirectoryChange[], lag: number) {
    if (!this.#directory || !directoryPilot(this.env,owner.split(":")[0])) return false;
    // A visible directory row must resolve even before the legacy timer scan reaches its owner.
    const timers = changes.filter(change => change.kind === "timer" && change.origin).map(change => change.id);
    if (timers.length) await this.indexConsoleTimers(owner, timers);
    this.#directory.publish(owner,changes);
    this.#directory.sql.exec("INSERT OR REPLACE INTO directory_progress VALUES(?,?,?)",owner.split(":")[0],Date.now(),lag);
    return true;
  }

  async directoryMembership(owner: string, realm: string, op: "joined"|"left"|"installed"|"removed", people: string[], at: number) {
    const tenant = owner.split(":")[0];
    if (!this.#directory || !directoryPilot(this.env,tenant)) return;
    this.#directory.membership(owner,realm,op,people,at);
  }

  async directoryProgress(tenant: string) {
    if (!directoryPilot(this.env,tenant) || !this.#directory) return null;
    const row = this.#directory.sql.exec<{remaining:number;oldest:number|null}>(`SELECT count(*) AS remaining,min(first_at) AS oldest
      FROM directory_owners WHERE tenant=? AND NOT EXISTS(SELECT 1 FROM directory_scanned WHERE owner=name)`,tenant).one();
    const status = this.#directory.sql.exec<{last_ack_at:number;replay_lag_ms:number}>("SELECT last_ack_at,replay_lag_ms FROM directory_progress WHERE tenant=?",tenant).toArray()[0];
    return {remaining:row.remaining, oldestUnscannedAt:row.oldest, lastAckAt:status?.last_ack_at ?? null, lastReplayLagMs:status?.replay_lag_ms ?? null};
  }

  #directoryNext() {
    if (!this.#directory) return null;
    let next: number|null = null;
    for (const tenant of directoryPilots(this.env).keys()) {
      const at = this.#directory.sql.exec<{at:number|null}>(`SELECT min(max(coalesce(b.retry,0),coalesce(d.checked+604800000,0))) AS at FROM directory_owners s
        LEFT JOIN directory_backfill b ON b.owner=s.name LEFT JOIN directory_scanned d ON d.owner=s.name
        WHERE s.tenant=?`,tenant).one().at;
      if (at !== null) next = Math.min(next ?? Infinity,at);
    }
    return next;
  }

  async #backfillDirectory() {
    if (!this.#directory) return null;
    let left = 12;
    for (const tenant of directoryPilots(this.env).keys()) {
      for (const {name} of this.#directory.pending(tenant,left)) {
        left--;
        this.#directory.registerLinkedGroup(name);
        const brain = this.env.BRAIN.getByName(name);
        // Place a retry before the RPC. An unavailable owner cannot strand the rest of the scan.
        this.#directory.sql.exec("INSERT OR REPLACE INTO directory_backfill VALUES(?,?)",name,Date.now()+60_000);
        try {
          const snapshot = await brain.directoryPrepare();
          if (!snapshot) continue;
          const {changes,lag} = snapshot;
          await this.publishDirectory(name,changes,lag);
          if (await brain.directoryAck(changes)) {
            this.#directory.sql.exec("INSERT OR REPLACE INTO directory_scanned VALUES(?,?)",name,Date.now());
            this.#directory.sql.exec("DELETE FROM directory_backfill WHERE owner=?",name);
          } else this.#directory.sql.exec("UPDATE directory_backfill SET retry=? WHERE owner=?",Date.now()+1_000,name);
        } catch { /* The recorded retry remains due. */ }
      }
      if (left === 0) break;
    }
    return this.#directoryNext();
  }

  // Candidate locations contain no display data. The Brain owns lifecycle and visibility.
  // Publishing candidates before confirmation prevents a crash between a local commit and discovery.
  async indexConsoleTimers(scope: string, ids: string[], scanned = false) {
    const { tenant, kind } = parseScope(scope);
    if (kind !== "chat" && kind !== "user") return;
    const refs = await Promise.all(ids.map(async id => [id, await timerDetailRef(scope, id)] as const));
    this.ctx.storage.transactionSync(() => {
      for (const [id, ref] of refs) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO console_timer_refs VALUES(?,?,?,?)", tenant, ref, scope, id);
      if (scanned) {
        this.ctx.storage.sql.exec("INSERT OR IGNORE INTO console_timer_scanned VALUES(?)", scope);
        this.ctx.storage.sql.exec("DELETE FROM console_timer_scan_failures WHERE scope=?", scope);
      }
    });
  }

  async scheduleTimerBackfill(tenant: string) {
    const sql = this.ctx.storage.sql;
    const pending = sql.exec("SELECT 1 FROM scopes WHERE tenant=? AND kind IN ('user','chat') AND NOT EXISTS (SELECT 1 FROM console_timer_scanned WHERE scope=scopes.name) LIMIT 1", tenant).toArray().length > 0;
    if (pending) {
      const due = Date.now() + 1000;
      sql.exec("INSERT OR IGNORE INTO console_timer_backfill VALUES(?,?)", tenant, due);
      await this.#seeTo(sql.exec<{due:number}>("SELECT due FROM console_timer_backfill WHERE tenant=?", tenant).one().due);
    }
    return pending || sql.exec(`SELECT 1 FROM console_timer_scan_failures f JOIN scopes s ON s.name=f.scope
      WHERE s.tenant=? AND f.abandoned_at IS NOT NULL LIMIT 1`,tenant).toArray().length > 0;
  }

  /** At most two owner RPCs per alarm. Both the identifier cursor and a failed owner's retry survive restart. */
  async #backfillTimers() {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const tenants = sql.exec<{tenant:string}>("SELECT tenant FROM console_timer_backfill WHERE due<=? ORDER BY due, tenant LIMIT 2", now).toArray();
    let budget = 2;
    for (const {tenant} of tenants) {
      const pending = () => sql.exec<{name:string; pos:string; retry:number}>(
        `SELECT s.name, coalesce(p.after_id,'') AS pos, coalesce(p.retry,0) AS retry
           FROM scopes s LEFT JOIN console_timer_scan_progress p ON p.scope=s.name
          WHERE s.tenant=? AND s.kind IN ('user','chat') AND NOT EXISTS (SELECT 1 FROM console_timer_scanned x WHERE x.scope=s.name)
          ORDER BY retry, s.name LIMIT ?`, tenant, Math.max(1,budget),
      ).toArray();
      for (const row of pending()) {
        if (budget === 0 || row.retry > now) break;
        budget--;
        sql.exec("INSERT OR REPLACE INTO console_timer_scan_progress VALUES(?,?,?)",row.name,row.pos,now+60_000);
        try {
          const ids = await this.env.BRAIN.getByName(row.name).consoleTimerIds(row.pos);
          await this.indexConsoleTimers(row.name,ids,ids.length < 64);
          if (ids.length === 64) sql.exec("DELETE FROM console_timer_scan_failures WHERE scope=? AND abandoned_at IS NULL",row.name);
          if (ids.length < 64) sql.exec("DELETE FROM console_timer_scan_progress WHERE scope=?",row.name);
          else sql.exec("UPDATE console_timer_scan_progress SET after_id=?, retry=? WHERE scope=?",ids[ids.length-1],now+1000,row.name);
        } catch {
          const {attempts,first_failed_at,abandoned_at} = sql.exec<{attempts:number;first_failed_at:number;abandoned_at:number|null}>(
            `INSERT INTO console_timer_scan_failures(scope,attempts,first_failed_at) VALUES(?,1,?)
             ON CONFLICT(scope) DO UPDATE SET attempts=attempts+1,first_failed_at=coalesce(first_failed_at,excluded.first_failed_at)
             RETURNING attempts,first_failed_at,abandoned_at`,row.name,now,
          ).one();
          if (attempts >= 3 && now-first_failed_at >= 24*60*60_000) {
            sql.exec("INSERT OR IGNORE INTO console_timer_scanned VALUES(?)",row.name);
            sql.exec("UPDATE console_timer_scan_progress SET retry=0 WHERE scope=?",row.name);
            if (abandoned_at === null) {
              sql.exec("UPDATE console_timer_scan_failures SET abandoned_at=? WHERE scope=?",now,row.name);
              console.log(JSON.stringify({event:"timer_backfill_abandoned",tenant,scope:row.name,attempts,first_failed_at}));
            }
          } else {
            const delay = Math.min(6*60*60_000, 60_000 * 2 ** Math.min(attempts-1,9));
            sql.exec("UPDATE console_timer_scan_progress SET retry=? WHERE scope=?",now+delay,row.name);
          }
        }
      }
      const next = pending()[0];
      if (next) sql.exec("UPDATE console_timer_backfill SET due=? WHERE tenant=?", Math.max(now+1000,next.retry), tenant);
      else sql.exec("DELETE FROM console_timer_backfill WHERE tenant=?",tenant);
    }
    return sql.exec<{at:number|null}>("SELECT min(due) AS at FROM console_timer_backfill").one().at;
  }

  async consoleTimerCandidates(tenant: string, after: string, exact = false) {
    return this.ctx.storage.sql.exec<{ scope: string; ref: string; timer: string }>(
      "SELECT scope,ref,timer FROM console_timer_refs WHERE tenant=? AND ref " + (exact ? "=" : ">") + " ? ORDER BY ref LIMIT 3", tenant, after,
    ).toArray();
  }

  async listTimerCandidates(viewer: ConnectorViewer, after: string) {
    if (!viewer.entry) return [];
    return this.ctx.storage.sql.exec<{ scope: string; ref: string; timer: string }>(
      `SELECT scope,ref,timer FROM console_timer_refs WHERE tenant=? AND ref>?
       AND (scope=? OR (? AND instr(scope,tenant || ':chat:')=1)) ORDER BY ref LIMIT ?`,
      viewer.tenant, after, viewer.tenant + ":user:" + viewer.entry.subject,
      Number(viewer.role === "agentAdmin" || viewer.entry.issuer === "feishu" || viewer.linked?.entry.issuer === "feishu"), timerWindowSize + 1,
    ).toArray();
  }

  async indexWorkflowPlace(scope: string, ids: string[], grants: string[], backfilled = false) {
    const tenant = scope.split(":")[0];
    const db = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) db.exec("INSERT OR IGNORE INTO workflow_locations(tenant,id,scope) VALUES(?,?,?)",tenant,id,scope);
      for (const owner of grants) db.exec("INSERT OR IGNORE INTO grant_places VALUES(?,?,?)",tenant,owner,scope);
      if (backfilled) db.exec("INSERT OR IGNORE INTO workflow_scanned_places VALUES(?)",scope);
    });
  }

  async retireWorkflowPlace(scope:string,id:string) {
    this.ctx.storage.sql.exec("INSERT INTO workflow_locations VALUES(?,?,?,1) ON CONFLICT(tenant,id) DO UPDATE SET retired=1 WHERE scope=excluded.scope",scope.split(":")[0],id,scope);
  }
  async unindexedWorkflowPlaces(tenant:string) {
    return this.ctx.storage.sql.exec<{name:string}>(`SELECT name FROM scopes WHERE tenant=?
      AND NOT EXISTS(SELECT 1 FROM workflow_scanned_places WHERE scope=name) ORDER BY name LIMIT 12`,tenant).toArray();
  }
  async workflowPlaces(tenant:string, options:{id?:string;grant?:string;after?:string;inclusive?:boolean}) {
    const {id,grant,after="",inclusive=false} = options;
    const db = this.ctx.storage.sql;
    if (id) return db.exec<{scope:string}>("SELECT scope FROM workflow_locations WHERE tenant=? AND id=?",tenant,id).toArray();
    const cmp = inclusive ? ">=" : ">";
    return grant ? db.exec<{scope:string}>("SELECT scope FROM grant_places WHERE tenant=? AND owner=? AND scope "+cmp+" ? ORDER BY scope LIMIT 64",tenant,grant,after).toArray()
      : db.exec<{scope:string}>("SELECT DISTINCT scope FROM workflow_locations WHERE tenant=? AND retired=0 AND scope "+cmp+" ? ORDER BY scope LIMIT 64",tenant,after).toArray();
  }

  async workflowStopKey(tenant: string, actor: string, key: string, target?: string) {
    const db = this.ctx.storage.sql;
    if (target) db.exec("INSERT OR IGNORE INTO workflow_stop_keys VALUES(?,?,?,?)",tenant,actor,key,target);
    return db.exec<{target:string}>("SELECT target FROM workflow_stop_keys WHERE tenant=? AND actor=? AND key=?",tenant,actor,key).toArray()[0]?.target;
  }

  async releaseWorkflowStopKey(tenant: string, actor: string, key: string, target: string) {
    this.ctx.storage.sql.exec("DELETE FROM workflow_stop_keys WHERE tenant=? AND actor=? AND key=? AND target=?",tenant,actor,key,target);
  }

  /**
   * The scopes that have said they are there, by name, a page at a time: all of them, or those of
   * a tenant or a kind. `next` is where to go on from, where there are more. (By name, which does
   * not change, so that every one of them is reached however many are told of meanwhile.)
   */
  async scopes(of: { tenant?: string; kind?: string; after?: string; limit?: number } = {}): Promise<{ scopes: { name: string; tenant: string; kind: string; first_at: number; noted_at: number }[]; next: string | null }> {
    const limit = Math.max(1, Math.min(500, of.limit ?? 500));
    const found = this.ctx.storage.sql
      .exec<{ name: string; tenant: string; kind: string; first_at: number; noted_at: number }>("SELECT name, tenant, kind, first_at, noted_at FROM scopes WHERE (?1 IS NULL OR tenant = ?1) AND (?2 IS NULL OR kind = ?2) AND name > ?3 ORDER BY name LIMIT ?4", of.tenant ?? null, of.kind ?? null, of.after ?? "", limit + 1)
      .toArray();
    return { scopes: found.slice(0, limit), next: found.length > limit ? found[limit - 1].name : null };
  }

  async createTenant(id: string, name: string): Promise<{ tenant: Tenant; api_key: string }> {
    if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(id)) throw new Error("tenant id must be lowercase letters, digits and hyphens");
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR IGNORE INTO tenants (id, name, created_at) VALUES (?, ?, ?)", id, name, Date.now());
    const tenant = sql.exec<Tenant & Record<string, SqlStorageValue>>("SELECT id, name, created_at FROM tenants WHERE id = ?", id).one();
    const secret = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const apiKey = `aoa_${secret}`;
    sql.exec("INSERT INTO api_keys (hash, tenant, created_at) VALUES (?, ?, ?)", await sha256(apiKey), id, Date.now());
    return { tenant: { id: tenant.id, name: tenant.name, created_at: tenant.created_at }, api_key: apiKey };
  }

  async inviteWebOwner(tenant: string, email: string): Promise<string | null> {
    const token = randomToken();
    const hash = await digest(token);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      if (!sql.exec("SELECT 1 FROM tenants WHERE id = ?", tenant).toArray().length || sql.exec("SELECT 1 FROM web_members WHERE tenant = ? AND role = 'owner'", tenant).toArray().length) return null;
      sql.exec("DELETE FROM web_owner_invites WHERE tenant = ? AND claimed_by IS NULL", tenant);
      sql.exec("INSERT INTO web_owner_invites (hash, tenant, email, expires) VALUES (?, ?, ?, ?)", hash, tenant, email.toLowerCase(), Date.now() + SESSION_SECONDS * 1000);
      return token;
    });
  }

  /** A verified assertion can create one session. Store only digests of the browser's secrets. */
  async openWebSession(identity: { sub: string; email: string; nonce: string; expires: number }): Promise<{ token: string } | { denied: true } | null> {
    const token = randomToken();
    const hash = await digest(token);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      sql.exec("DELETE FROM web_logins WHERE expires <= ?", now);
      sql.exec("DELETE FROM web_sessions WHERE expires <= ?", now);
      if (identity.expires <= now || sql.exec("SELECT 1 FROM web_logins WHERE nonce = ?", identity.nonce).toArray().length) return null;
      sql.exec("INSERT INTO web_logins VALUES (?, ?)", identity.nonce, identity.expires);
      if (applyInvitations(this.ctx.storage, identity.sub, identity.email, now)) this.ctx.waitUntil(this.#seeTo(now));
      const admitted = sql.exec("SELECT 1 FROM web_members WHERE sub=? LIMIT 1", identity.sub).toArray().length;
      if (!admitted && !pendingOwner(sql, identity.email, now)) return { denied: true };
      sql.exec("INSERT INTO web_accounts (sub, person, email) VALUES (?, ?, ?) ON CONFLICT(sub) DO UPDATE SET email=excluded.email", identity.sub, 'web/' + crypto.randomUUID(), identity.email);
      sql.exec("INSERT INTO web_sessions VALUES (?, ?, ?)", hash, identity.sub, now + SESSION_SECONDS * 1000);
      return { token };
    });
  }

  #identityStore?: PersonLinks;
  get #links() {
    return (this.#identityStore ??= new PersonLinks(this.ctx.storage));
  }

  async identityWithdrawal(tenant:string,app:string,org:string,subject:string,at:number,refresh:boolean) {
    if (!linkingEnabled(this.env,tenant) || !Number.isSafeInteger(at) || at<=0 || at>Date.now()+60_000 ||
        !this.ctx.storage.sql.exec("SELECT 1 FROM feishu_apps WHERE tenant=? AND app_id=? AND identity_org=?",tenant,app,org).toArray().length) return;
    await this.#renew.withdraw(tenant,JSON.stringify([app,org,subject]),Math.min(at,Date.now()),refresh);
  }
  async noteIdentityOrganization(tenant:string, app:string, org:string) {
    if (!linkingEnabled(this.env,tenant)) return;
    const changed=this.ctx.storage.transactionSync(()=>{
      if (!recordVerifiedOrganization(this.ctx.storage.sql,tenant,app,org)) return false;
      if (this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_oauth_credentials'").toArray().length)
        this.#links.releaseQuarantined({tenant,app});
      return true;
    });
    if (changed) await this.#seeTo(Date.now());
  }
  #renewal?: IdentityRenewal;
  get #renew() {return this.#renewal ??= new IdentityRenewal(this.ctx.storage,this.env,this.#links,at=>this.#seeTo(at));}
  get #oauth() { return new IdentityOAuth(this.ctx.storage,this.env,this.#links); }
  async identityOAuthConfig(tenant:string,session:string) {
    const viewer=await this.webViewer(session);
    const membership=viewer?.agents.find(a=>a.id===tenant);
    if (!canManageRole(membership?.role) || !linkingEnabled(this.env,tenant) || !isOn(this.env,"feishu")) return null;
    const apps=this.ctx.storage.sql.exec<{app_id:string;transport:string}>("SELECT app_id,transport FROM feishu_apps WHERE tenant=? LIMIT 2",tenant).toArray();
    if (!apps.length) return null;
    let connected:boolean|null=null, observed_at:number|null=null;
    if(apps.length===1 && apps[0].transport==="long_connection") {
      try {
        const s:Record<string,unknown>=await this.env.FEISHU_LINKS.getByName(apps[0].app_id).status();
        connected=typeof s.connected==="boolean" ? s.connected : null;
        const times=[s.connected_at,s.last_frame_at].filter((v):v is number=>typeof v==="number" && Number.isSafeInteger(v) && v>0);
        observed_at=times.length ? Math.max(...times) : null;
      } catch { /* A link read may be temporarily unavailable. */ }
    }
    if (!canManageRole((await this.webViewer(session))?.agents.find(a=>a.id===tenant)?.role)) return null;
    return {installed:true as const,delivery:{connected,observed_at}};
  }
  async identityOAuthStart(tenant:string, session:string, installation?:string) {
    const result=await this.#oauth.start(tenant,await digest(session),installation);
    const notice = this.#links.nextNotice([tenant]);
    if (result.ok) await this.#seeTo(Math.min(result.expires_at, notice ?? result.expires_at));
    else if (notice !== null) await this.#seeTo(notice);
    return result;
  }
  async identityOAuthCallback(state:string, code:string, session:string) {
    if (!this.env.PERSON_IDENTITY_LINKING?.trim() || !this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_attempts'").toArray().length)
      return {ok:false as const,error:"expired" as const};
    return this.#oauth.callback(state,code,await digest(session));
  }
  async identityOAuthCancel(tenant:string, attempt:string, session:string) {
    return this.#oauth.cancel(tenant,attempt,await digest(session));
  }
  async identityOAuthConfirm(tenant:string, attempt:string, session:string, commit:boolean) {
    const hash=await digest(session);
    if (commit) await this.#seeTo(Date.now());
    const result=await this.#oauth.confirm(tenant,attempt,hash,commit);
    if (commit) await this.#seeTo(Date.now());
    return result;
  }
  async personLinkWeb(
    tenant: string,
    session: string,
    action: BrowserAction,
    ingress = "",
  ): Promise<LinkResponse> {
    if (!linkingEnabled(this.env, tenant))
      return action.kind === "status" ? { status: 200, body: unavailable } : problem(404, "linking_unavailable");
    const hash = await digest(session);
    const who = this.#links.webUser(tenant, hash);
    if (!who) return problem(404, "not_found");
    switch (action.kind) {
      case "status": {
        const status = this.#links.status(tenant, who);
        // Someone who would have to start linking learns up front that it cannot work here yet, not after trying.
        const body = status.body as WebIdentityResponse;
        if (status.status === 200 && body?.linking === "available" &&
            ["none", "pending", "suspended"].includes(body.link?.state) && !(await this.#oauth.configured(tenant)))
          return { ...status, body: { ...body, oauth: "not_configured" } };
        return status;
      }
      case "issue":
        return this.#links.issue(tenant, who, await digest(ingress));
      case "challenge":
        return this.#links.challenge(tenant, who, action.attempt);
      case "cancel":
        return this.#links.cancel(tenant, who, action.attempt);
      case "confirm": {
        const chat = this.#links.confirmedChat(tenant, who, action.attempt);
        let name: string | null = null;
        if (chat) {
          try {
            name = await liveChatName(this.env, chat);
          } catch (failure) {
            if (failure instanceof LinkLookupUnavailable && failure.reason === "permission")
              await this.#directoryGuide(tenant, chat);
            return problem(503, "chat_verification_unavailable");
          }
        }
        if (chat && !name) return problem(503, "chat_verification_unavailable");
        await this.#seeTo(Date.now());
        const result = this.#links.confirmBrowser(tenant, who, action.attempt, chat ?? null, name);
        await this.#seeTo(Date.now());
        return result;
      }
      case "list":
      case "remove": {
        const entry = { issuer: "web", realm: tenant, subject: who.person };
        const checked = this.#links.canManage(tenant, who) ? null : await this.lookupViewerLink(tenant, entry);
        if (!this.#links.webUser(tenant, hash) || !this.#links.canManage(tenant, who, checked?.generation))
          return problem(404, "not_found");
        if (action.kind === "list") return this.#links.list(tenant, action.after);
        await this.#seeTo(Date.now());
        const result = this.#links.remove(tenant, who, action.generation, action.link, checked?.generation);
        await this.#seeTo(Date.now());
        return result;
      }
      case "unlink": {
        await this.#seeTo(Date.now());
        const result = this.#links.remove(tenant, who, action.generation);
        await this.#seeTo(Date.now());
        return result;
      }
    }
  }

  async #directoryGuide(tenant: string, who: ChatPerson) {
    this.#links.directoryGuide(tenant, who);
    await this.#seeTo(Date.now());
  }

  async knownLinkCodes(tenant:string,codes:string[],message?:{app:string;org:string;id:string}) {
    if (!linkingEnabled(this.env,tenant) || !this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_link_attempts'").toArray().length) return false;
    return this.#links.knownCodes(tenant,codes,message);
  }
  async personLinkPlain(
    tenant: string,
    who: ChatPerson,
    event: string,
    room: string,
    at: number,
    reply: { kind: "confirm" | "refuse"; specific: boolean },
  ): Promise<boolean> {
    if (!linkingEnabled(this.env, tenant) || !isOn(this.env, "feishu")) return false;
    const pending = await this.#links.plainAttempt(tenant, who, event, room, at);
    if (!pending) return false;
    if ("seen" in pending) return !!pending.consume;
    const brain = this.env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: who.subject }));
    const ambiguous = !reply.specific && (await brain.hasPendingFeishuQuestion(tenant, who, room, pending.promptAt));
    await this.personLinkChat(
      tenant,
      who,
      event,
      ambiguous ? { kind: "clarify" } : { kind: reply.kind, attempt: pending.attempt },
      room,
    );
    return !ambiguous;
  }

  async personLinkChat(tenant: string, sender: ChatPerson, event: string, action: ChatAction, room?: string) {
    if (!linkingEnabled(this.env, tenant) || !isOn(this.env, "feishu")) return;
    const app = await this.feishuApp(sender.app);
    if (app?.tenant !== tenant) return;
    let label: string | null = null,
      permission = false;
    if (action.kind === "confirm" && this.#links.claimedBy(tenant, sender, action.attempt)) {
      try {
        label = await liveChatName(this.env, sender);
      } catch (failure) {
        if (failure instanceof LinkLookupUnavailable && failure.reason === "permission") {
          permission = true;
          await this.#directoryGuide(tenant, sender);
        }
      }
    }
    await this.#seeTo(Date.now());
    const consumed=await this.#links.chat(tenant, sender, event, action, label ?? undefined, room, permission);
    await this.#seeTo(Date.now());
    return consumed;
  }

  async #deliverLinkNotices(now: number): Promise<number | null> {
    const tenants = (this.env.PERSON_IDENTITY_LINKING ?? "").split(/[\s,]+/).filter(Boolean);
    if (
      !tenants.length ||
      !this.ctx.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name='person_link_notices'").toArray().length
    )
      return null;
    for (const row of this.#links.due(now, tenants)) {
      try {
        if (row.target.startsWith("[")) {
          if (!isOn(this.env, "feishu")) {
            this.#links.retry(row.id, row.tries);
            continue;
          }
          const chat = decodeChat(row.target);
          if ((await this.feishuApp(chat.app))?.tenant !== row.tenant) {
            this.#links.delivered(row.id);
            continue;
          }
          await sendToPerson(this.env, chat.app, chat.subject, row.id, { text: row.text });
        } else {
          const brain = this.env.BRAIN.getByName(scopeName({ tenant: row.tenant, kind: "user", id: row.target }));
          if (!(await brain.webIdentityNotice(row.tenant, row.target, row.id, row.text)))
            throw new Error("private notice unavailable");
        }
        this.#links.delivered(row.id, true);
      } catch {
        this.#links.retry(row.id, row.tries);
      }
    }
    return this.#links.nextNotice(tenants);
  }

  /** RPC serializes errors without subclass fields; preserve the reason explicitly across this one boundary. */
  async viewerLinkResult(tenant:string, authenticated:Entry) {
    try { return {link:await this.lookupViewerLink(tenant,authenticated)}; }
    catch (failure) { return {failure:failure instanceof LinkLookupUnavailable ? failure.reason : "temporary" as const}; }
  }

  async lookupViewerLink(tenant: string, authenticated: Entry): Promise<ViewerLink | null> {
    if (!linkingEnabled(this.env, tenant)) return null;
    const sql = this.ctx.storage.sql;
    const before = lookupRecord(this.ctx.storage, tenant, authenticated);
    if (!before || !await this.#renew.current(tenant,before.counterpart.generation)) return null;
    const credential=credentialCurrent(sql,tenant,before.counterpart.generation);
    if (!credential || (credential==="code" && !await liveChatName(this.env, before.chat))) return null;
    const current = lookupRecord(this.ctx.storage, tenant, authenticated);
    return current?.counterpart.generation === before.counterpart.generation && credentialCurrent(sql,tenant,current.counterpart.generation) ? current.counterpart : null;
  }

  async hasWebMember(tenant: string, person: string): Promise<boolean> {
    return this.ctx.storage.sql.exec(
      "SELECT 1 FROM web_accounts a JOIN web_members m ON m.sub=a.sub WHERE m.tenant=? AND a.person=?", tenant, person
    ).toArray().length > 0;
  }

  async webViewer(session: string) {
    return webViewer(this.ctx.storage.sql, await digest(session));
  }

  async refreshWebSession(session: string) {
    const hash = await digest(session);
    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      const viewer = webViewer(sql, hash);
      if (!viewer) return null;
      const now = Date.now();
      if (applyInvitations(this.ctx.storage, viewer.sub, viewer.email, now)) this.ctx.waitUntil(this.#seeTo(now));
      const updated = webViewer(sql, hash)!;
      if (updated.agents.length || pendingOwner(sql, viewer.email, now)) {
        // Only the channel kind leaves the registry, once per workspace even with several installations.
        const feishu = new Set(isOn(this.env, "feishu") ? sql.exec<{ tenant: string }>(
          "SELECT DISTINCT f.tenant FROM feishu_apps f JOIN web_members m ON m.tenant = f.tenant WHERE m.sub = ?",
          updated.sub,
        ).toArray().map(row => row.tenant) : []);
        return { ...updated, agents: updated.agents.map(agent => ({
          ...agent, chat_channels: feishu.has(agent.id) ? [{ id: "feishu", display_name: "飞书", linking: linkingEnabled(this.env,agent.id) ? "oauth" as const : "code" as const }] : [],
        })) };
      }
      sql.exec("DELETE FROM web_sessions WHERE hash=?", hash);
      return null;
    });
  }

  async webMembers(session: string, tenant: string, change?: MemberChange) {
    const hash=await digest(session);
    if (change?.action==="remove") {
      const viewer=webViewer(this.ctx.storage.sql,hash);
      if (canManageRole(viewer?.agents.find(agent=>agent.id===tenant)?.role)) await this.#seeTo(Date.now());
    }
    return manageMembers(this.ctx.storage, { kind: "session", hash }, tenant, change);
  }

  async adminWebMembers(tenant: string, change?: MemberChange) {
    // Platform removal is silent and has no identity notice to schedule.
    return manageMembers(this.ctx.storage, { kind: "platform" }, tenant, change);
  }

  async acceptWebOwner(session: string, invite: string) {
    return claimOwner(this.ctx.storage, await digest(session), await digest(invite),
      (tenant,sub)=>{ PersonLinks.forgetMembership(this.ctx.storage,tenant,sub,{kind:"system",id:"owner_claim"}); });
  }

  async closeWebSession(session: string) {
    this.ctx.storage.sql.exec("DELETE FROM web_sessions WHERE hash = ?", await digest(session));
  }

  async authenticate(apiKey: string): Promise<string | null> {
    if (!apiKey.startsWith("aoa_")) return null;
    const rows = this.ctx.storage.sql.exec<{ tenant: string }>("SELECT tenant FROM api_keys WHERE hash = ?", await sha256(apiKey)).toArray();
    return rows[0]?.tenant ?? null;
  }

  async hasConnectorAgent(tenant: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM tenants WHERE id=?", tenant).toArray().length > 0;
  }

  async isConnectorAdmin(tenant: string, entry: Entry): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM connector_admins WHERE tenant=? AND issuer=? AND realm=? AND subject=?",
      tenant, entry.issuer, entry.realm, entry.subject).toArray().length > 0;
  }

  /** Replace the allowlist atomically, including an empty list to remove every entry. */
  async setConnectorAdmins(tenant: string, entries: Entry[]): Promise<void> {
    this.#requireTenant(tenant);
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;
      sql.exec("DELETE FROM connector_admins WHERE tenant=?", tenant);
      for (const e of entries) sql.exec("INSERT OR IGNORE INTO connector_admins VALUES(?,?,?,?)", tenant,e.issuer,e.realm,e.subject);
    });
  }

  async linkGithubInstallation(installationId: string, tenant: string): Promise<void> {
    this.#requireTenant(tenant);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      const changed = sql.exec("INSERT INTO github_installations (installation_id, tenant) VALUES (?, ?) ON CONFLICT(installation_id) DO UPDATE SET tenant = excluded.tenant WHERE github_installations.tenant != excluded.tenant RETURNING tenant", installationId, tenant).toArray();
      if (changed.length && this.#directory) {
        for (const pilot of directoryPilots(this.env).keys()) this.#directory.installationChanged(pilot, installationId);
      }
      // (GitHub says nothing of this: a watch of another tenant waiting on it ends here, in the same step.)
      this.#endWaiting("installation = ? AND tenant != ?", [installationId, tenant], "notset", { why: "gone" });
    });
    if (guidanceEnabled(this.env)) this.#setup.install(tenant, installationId);
    await this.#seeTo(Date.now());
  }

  async tenantForGithubInstallation(installationId: string): Promise<string | null> {
    const rows = this.ctx.storage.sql
      .exec<{ tenant: string }>("SELECT tenant FROM github_installations WHERE installation_id = ?", installationId)
      .toArray();
    return rows[0]?.tenant ?? null;
  }

  /**
   * Registers one repository as a tenant's, for a webhook configured on the repository itself
   * rather than through a GitHub App (such webhooks carry no installation id).
   */
  async linkGithubRepo(repo: string, tenant: string): Promise<{ webhook_secret: string }> {
    this.#requireTenant(tenant);
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must be owner/name");
    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ tenant: string }>("SELECT tenant FROM github_repos WHERE repo = ?", repo.toLowerCase()).toArray()[0];
    if (existing && existing.tenant !== tenant) throw new Error("that repository is registered to another tenant");
    // Each repository gets its own webhook secret. Whoever configures the hook on one repository
    // learns only that repository's secret and cannot sign events in another repository's name.
    const secret = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
    sql.exec("INSERT INTO github_repos (repo, tenant, secret) VALUES (?, ?, ?) ON CONFLICT(repo) DO UPDATE SET secret = excluded.secret", repo.toLowerCase(), tenant, secret);
    return { webhook_secret: secret };
  }

  async githubRepo(repo: string): Promise<{ tenant: string; secret: string | null } | null> {
    const row = this.ctx.storage.sql.exec<{ tenant: string; secret: string | null }>("SELECT tenant, secret FROM github_repos WHERE repo = ?", repo.toLowerCase()).toArray()[0];
    return row ? { tenant: row.tenant, secret: row.secret } : null;
  }

  async githubInstallations(tenant: string): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ installation_id: string }>("SELECT installation_id FROM github_installations WHERE tenant = ?", tenant).toArray().map((r) => r.installation_id);
  }

  /** Registers (or updates) the Feishu bot app a tenant uses. Its webhook is /v1/feishu/events/<app_id>. */
  async setFeishuApp(
    tenant: string,
    app: { app_id: string; app_secret: string; encrypt_key?: string; verification_token?: string; bot_open_id?: string; transport?: "webhook" | "long_connection" },
    options: { only?: boolean } = {},
  ): Promise<{ ok: true } | { ok: false; registered: string }> {
    this.#requireTenant(tenant);
    if (!/^[A-Za-z0-9_]{1,64}$/.test(app.app_id) || !app.app_secret) throw new Error("app_id and app_secret are required");
    const transport = app.transport ?? "webhook";
    if (transport !== "webhook" && transport !== "long_connection") throw new Error("transport must be webhook or long_connection");
    // Over the long connection nothing is delivered to a public address, so there is nothing to
    // encrypt or sign. A webhook is only served encrypted and signed.
    if (transport === "webhook" && !app.encrypt_key) throw new Error("an encrypt_key is required: events are only accepted encrypted and signed");
    const owner = this.ctx.storage.sql.exec<{ tenant: string }>("SELECT tenant FROM feishu_apps WHERE app_id = ?", app.app_id).toArray()[0]?.tenant;
    if (owner && owner !== tenant) throw new Error("that app is registered to another tenant");
    // A removed app keeps the tenant it belonged to: authorisations and pending deliveries are named
    // by app id, so the id never moves to another tenant.
    const removedFrom = this.ctx.storage.sql.exec<{ tenant: string }>("SELECT tenant FROM feishu_apps_removed WHERE app_id = ?", app.app_id).toArray()[0]?.tenant;
    if (removedFrom && removedFrom !== tenant) throw new Error("that app was registered to another tenant");
    // One chat app per tenant where the caller asks for it (the operator's registration): checked and
    // written in this one call, so two registrations at once cannot both pass.
    if (options.only && !owner) {
      const other = this.ctx.storage.sql.exec<{ app_id: string }>("SELECT app_id FROM feishu_apps WHERE tenant = ? AND app_id <> ? LIMIT 1", tenant, app.app_id).toArray()[0]?.app_id;
      if (other) return { ok: false, registered: other };
    }
    this.ctx.storage.sql.exec("DELETE FROM feishu_apps_removed WHERE app_id = ?", app.app_id);
    this.ctx.storage.sql.exec(
      `INSERT INTO feishu_apps (app_id, tenant, app_secret, encrypt_key, verification_token, bot_open_id, transport) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(app_id) DO UPDATE SET app_secret = excluded.app_secret, encrypt_key = excluded.encrypt_key,
         identity_org=CASE WHEN feishu_apps.identity_org='' THEN NULL ELSE feishu_apps.identity_org END,
         verification_token = excluded.verification_token, bot_open_id = excluded.bot_open_id, transport = excluded.transport, token = NULL, token_expires_at = NULL`,
      app.app_id,
      tenant,
      app.app_secret,
      app.encrypt_key ?? null,
      app.verification_token ?? null,
      app.bot_open_id ?? null,
      transport,
    );
    return { ok: true };
  }

  /**
   * Removes a tenant's chat app registration that holds nothing live: no long connection, no chat
   * with listening on or not yet cleared, and no person linked through it. Anything else is refused
   * with what stands in the way, rather than left behind half retired. Checked and removed in this one
   * call. The app id stays the tenant's (see `setFeishuApp`).
   */
  async removeFeishuApp(tenant: string, appId: string): Promise<{ removed: true } | { removed: false; why: "unknown" | "long_connection" | "listening" | "linked" }> {
    this.#requireTenant(tenant);
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ transport: string }>("SELECT transport FROM feishu_apps WHERE tenant = ? AND app_id = ?", tenant, appId).toArray()[0];
    if (!row) return { removed: false, why: "unknown" };
    if (row.transport === "long_connection") return { removed: false, why: "long_connection" };
    if (sql.exec("SELECT 1 FROM chat_ambient WHERE app_id = ? AND (on_ = 1 OR cleared_gen < gen) LIMIT 1", appId).toArray().length) return { removed: false, why: "listening" };
    const has = (table: string) => sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
    const linked =
      (has("person_links") && sql.exec("SELECT 1 FROM person_links WHERE tenant = ? AND chat IS NOT NULL AND json_extract(chat, '$[0]') = ? LIMIT 1", tenant, appId).toArray().length > 0) ||
      (has("person_oauth_credentials") && sql.exec("SELECT 1 FROM person_oauth_credentials WHERE tenant = ? AND app = ? LIMIT 1", tenant, appId).toArray().length > 0);
    if (linked) return { removed: false, why: "linked" };
    sql.exec("DELETE FROM feishu_apps WHERE tenant = ? AND app_id = ?", tenant, appId);
    sql.exec("INSERT INTO feishu_apps_removed (app_id, tenant, at) VALUES (?, ?, ?) ON CONFLICT(app_id) DO UPDATE SET tenant = excluded.tenant, at = excluded.at", appId, tenant, Date.now());
    return { removed: true };
  }

  async feishuApp(appId: string): Promise<FeishuApp | null> {
    const row = this.ctx.storage.sql.exec("SELECT * FROM feishu_apps WHERE app_id = ?", appId).toArray()[0] as unknown as FeishuApp | undefined;
    return row ? { ...row } : null;
  }

  /**
   * Whether listening may be turned on in this app's chats. Turned off, it is ended in every chat
   * of the app at once: those are returned, each with its new generation, for their Brains to be
   * told. Null for an app that is not known.
   */
  async setFeishuAmbient(appId: string, allowed: boolean, defaultOn = false, announce?: boolean): Promise<{ allowed: boolean; default_on: boolean; ended: ChatAmbient[] } | null> {
    if (typeof allowed !== "boolean" || typeof defaultOn !== "boolean" || (announce !== undefined && typeof announce !== "boolean")) throw new Error("allowed, default_on and announce must be true or false");
    if (!(await this.feishuApp(appId))) return null;
    return this.ctx.storage.transactionSync(() => {
      // (Whether a card is posted, where given, in the same write: one save, never half of it.)
      this.ctx.storage.sql.exec("UPDATE feishu_apps SET ambient = ?, ambient_default = ?, ambient_announce = COALESCE(?, ambient_announce) WHERE app_id = ?", allowed ? 1 : 0, allowed && defaultOn ? 1 : 0, announce === undefined ? null : announce ? 1 : 0, appId);
      // Ended now, and any ended before whose Brain has not yet confirmed it emptied what it kept: asked again.
      // (Each chat's decision is left as it was: the app no longer recording is not anyone's decision for a
      // chat, and where nobody decided, recording on by default comes back to it as the app may record again.)
      const ended = allowed ? [] : [...this.ctx.storage.sql.exec("UPDATE chat_ambient SET on_ = 0, gen = gen + 1 WHERE app_id = ? AND on_ = 1 RETURNING *", appId).toArray(), ...this.ctx.storage.sql.exec("SELECT * FROM chat_ambient WHERE app_id = ? AND on_ = 0 AND cleared_gen < gen", appId).toArray()].map(ambientOf).filter((each, at, all) => all.findIndex((other) => other.chat === each.chat) === at);
      return { allowed, default_on: allowed && defaultOn, ended };
    });
  }

  /**
   * How proactive replies are set for an app: on or off where a chat was not set apart (`speakDefault`), and
   * its scope (`goal`, null for the built-in one); either or both, in one write. Null for an app that is not known.
   */
  async setFeishuAmbientSpeak(appId: string, change: { speakDefault?: boolean; goal?: string | null }): Promise<{ speak_default: boolean; goal: string | null } | null> {
    if (change.speakDefault !== undefined && typeof change.speakDefault !== "boolean") throw new Error("speak_default must be true or false");
    if (change.goal !== undefined && change.goal !== null && (typeof change.goal !== "string" || change.goal.length > AMBIENT_GOAL_MAX)) throw new Error(`goal must be text of at most ${AMBIENT_GOAL_MAX} characters, or null`);
    return this.ctx.storage.transactionSync(() => {
      const before = this.#inForce(appId);
      const row = this.ctx.storage.sql
        .exec<{ ambient_speak: number; ambient_goal: string | null }>(
          "UPDATE feishu_apps SET ambient_speak = COALESCE(?, ambient_speak), ambient_goal = CASE WHEN ? THEN ? ELSE ambient_goal END WHERE app_id = ? RETURNING ambient_speak, ambient_goal",
          change.speakDefault === undefined ? null : change.speakDefault ? 1 : 0,
          change.goal !== undefined ? 1 : 0,
          change.goal ?? null,
          appId,
        )
        .toArray()[0];
      if (!row) return null;
      this.#settleSpeak(appId, before);
      return { speak_default: row.ambient_speak === 1, goal: row.ambient_goal };
    });
  }

  /**
   * Proactive replies in one recorded chat, set apart from the app's default: on, off, or (null) as the app has
   * it. Recording itself is left as it is. Null for a chat recording was never turned on in.
   */
  async setChatSpeak(appId: string, chat: string, speak: boolean | null): Promise<AmbientConfig | null> {
    if (speak !== null && typeof speak !== "boolean") throw new Error("speak must be true, false or null");
    return this.ctx.storage.transactionSync(() => {
      const before = this.#inForce(appId, chat);
      if (before.size === 0) return null;
      this.ctx.storage.sql.exec("UPDATE chat_ambient SET speak = ? WHERE app_id = ? AND chat = ?", speak === null ? null : speak ? 1 : 0, appId, chat);
      this.#settleSpeak(appId, before, chat);
      return this.#ambientConfig(appId, chat);
    });
  }

  /**
   * How proactive replies are set in force, by chat (one, or every one of the app): on or off, and the scope.
   * What everything derived from it (`speak_since`, `speak_conf`) follows: see #settleSpeak.
   */
  #inForce(appId: string, chat?: string): Map<string, { speak: boolean; goal: string | null }> {
    // (One chat by its key alone: only a change for the whole app reads the whole app's chats.)
    const select = "SELECT c.chat, c.on_, c.speak, c.goal, a.ambient_speak, a.ambient_goal FROM chat_ambient c JOIN feishu_apps a ON a.app_id = c.app_id WHERE c.app_id = ?";
    const rows = (chat === undefined ? this.ctx.storage.sql.exec(select, appId) : this.ctx.storage.sql.exec(`${select} AND c.chat = ?`, appId, chat)).toArray() as { chat: string; on_: number; speak: number | null; goal: string | null; ambient_speak: number; ambient_goal: string | null }[];
    // (On only where recording is: a chat's own setting changed while it is off changes nothing in force.)
    return new Map(rows.map((row) => [row.chat, { speak: row.on_ === 1 && (row.speak ?? row.ambient_speak) === 1, goal: row.goal ?? row.ambient_goal ?? null }]));
  }

  /**
   * After a change of how proactive replies are set: in each chat where what is in force changed, a new version,
   * and, where they are on now and were not, on from now. Nowhere else does anything derived change: setting the
   * same again, or the same reached another way (its own setting, or the app's), is no change.
   */
  #settleSpeak(appId: string, before: Map<string, { speak: boolean; goal: string | null }>, chat?: string): void {
    const after = this.#inForce(appId, chat);
    for (const [chat, was] of before) {
      const now = after.get(chat);
      if (!now || (now.speak === was.speak && now.goal === was.goal)) continue;
      this.ctx.storage.sql.exec("UPDATE chat_ambient SET speak_conf = speak_conf + 1, speak_since = CASE WHEN ? THEN ? ELSE speak_since END WHERE app_id = ? AND chat = ?", now.speak && !was.speak ? 1 : 0, Date.now(), appId, chat);
    }
  }

  /** What was decided of a member's request about a chat's scope, in this message; null where nothing was yet. */
  async goalDecision(appId: string, chat: string, messageId: string): Promise<GoalDecision | null> {
    return (this.ctx.storage.sql.exec("SELECT person, action, goal, outcome, shown FROM ambient_goal_decisions WHERE app_id = ? AND message_id = ? AND chat = ?", appId, messageId, chat).toArray()[0] as unknown as GoalDecision | undefined) ?? null;
  }

  /**
   * Records what a member's request in one message comes to, and does it: once for that message. Done only where how
   * proactive replies stand is still what it was worked out against (`against`: recording on, under that generation and
   * version); otherwise it is kept as "stale" and nothing changes. Asked again for the same message, what was decided then.
   */
  async decideChatGoal(appId: string, chat: string, messageId: string, decision: { action: "keep" | "default" | "set"; goal?: string }, against: { on: boolean; gen: number; version: string }, person: string): Promise<GoalDecision> {
    if (decision.action === "set" && (typeof decision.goal !== "string" || decision.goal === "" || decision.goal.length > AMBIENT_GOAL_MAX)) throw new Error(`goal must be text of at most ${AMBIENT_GOAL_MAX} characters`);
    return this.ctx.storage.transactionSync(() => {
      const kept = this.ctx.storage.sql.exec("SELECT person, action, goal, outcome, shown FROM ambient_goal_decisions WHERE app_id = ? AND message_id = ? AND chat = ?", appId, messageId, chat).toArray()[0] as unknown as GoalDecision | undefined;
      if (kept) return kept;
      const now = this.#ambientConfig(appId, chat);
      const stands = now !== null && now.on && against.on && now.gen === against.gen && now.version === against.version;
      const outcome: GoalDecision["outcome"] = !stands ? "stale" : decision.action === "keep" ? "kept" : "applied";
      const goal = decision.action === "set" ? decision.goal! : null;
      if (outcome === "applied") {
        const before = this.#inForce(appId, chat);
        this.ctx.storage.sql.exec("UPDATE chat_ambient SET goal = ? WHERE app_id = ? AND chat = ?", goal, appId, chat);
        this.#settleSpeak(appId, before, chat);
      }
      this.ctx.storage.sql.exec("DELETE FROM ambient_goal_decisions WHERE at < ?", Date.now() - 7 * 86_400_000);
      const shown = outcome === "stale" ? null : (this.#inForce(appId, chat).get(chat)?.goal ?? null);
      this.ctx.storage.sql.exec("INSERT INTO ambient_goal_decisions (app_id, message_id, chat, person, action, goal, outcome, shown, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", appId, messageId, chat, person, decision.action, goal, outcome, shown, Date.now());
      return { person, action: decision.action, goal, outcome, shown };
    });
  }

  /** How proactive replies stand in one chat, as in force now; null where recording was never turned on in it. */
  async ambientConfig(appId: string, chat: string): Promise<AmbientConfig | null> {
    return this.#ambientConfig(appId, chat);
  }

  #ambientConfig(appId: string, chat: string): AmbientConfig | null {
    const row = this.ctx.storage.sql.exec<Record<string, number | string | null>>("SELECT on_, gen, at, speak_since, speak_conf FROM chat_ambient WHERE app_id = ? AND chat = ?", appId, chat).toArray()[0];
    if (!row) return null;
    const set = this.#inForce(appId, chat).get(chat)!;
    const on = row.on_ === 1;
    // From the later of this generation's turning on and proactive replies' last turning on (see #settleSpeak).
    return { on, gen: Number(row.gen), speak: set.speak, since: Math.max(Number(row.at ?? 0), Number(row.speak_since ?? 0)), goal: set.goal, version: String(row.speak_conf) };
  }

  /** Whether turning recording on in this app's chats posts a card there. Null for an app that is not known. */
  async setFeishuAmbientAnnounce(appId: string, announce: boolean): Promise<boolean | null> {
    if (typeof announce !== "boolean") throw new Error("announce must be true or false");
    return this.ctx.storage.sql.exec("UPDATE feishu_apps SET ambient_announce = ? WHERE app_id = ? RETURNING 1", announce ? 1 : 0, appId).toArray().length > 0 ? announce : null;
  }

  /**
   * Turns listening on in one chat, for an app that may. A chat where it is on already keeps its
   * generation (and its retention, unless another is given): asking twice is not a change.
   */
  async enableChatAmbient(appId: string, chat: string, by: string, retentionMs?: number): Promise<ChatAmbient | "not_allowed" | "bad_retention" | null> {
    // (Said as an answer, not thrown: an operator's slip is theirs to be told of, and nothing is wrong here.)
    if (retentionMs !== undefined && (!Number.isInteger(retentionMs) || retentionMs < 3_600_000 || retentionMs > AMBIENT_RETENTION_MAX_MS)) return "bad_retention";
    const app = await this.feishuApp(appId);
    if (!app) return null;
    if (!app.ambient) return "not_allowed";
    return this.ctx.storage.transactionSync(() => {
      const was = this.ctx.storage.sql.exec<{ on_: number }>("SELECT on_ FROM chat_ambient WHERE app_id = ? AND chat = ?", appId, chat).toArray()[0];
      // A retention not given is the one it has, where it is on; the default where it is turned on now.
      const row = this.ctx.storage.sql
        .exec(
          `INSERT INTO chat_ambient (app_id, chat, tenant, on_, gen, by_, at, retention_ms, decided, announce) VALUES (?, ?, ?, 1, 1, ?, ?, ?, 1, (SELECT ambient_announce FROM feishu_apps WHERE app_id = ?1))
           ON CONFLICT(app_id, chat) DO UPDATE SET
             announce = CASE WHEN on_ = 1 THEN announce ELSE excluded.announce END,
             retention_ms = CASE WHEN ? IS NOT NULL THEN excluded.retention_ms WHEN on_ = 1 THEN retention_ms ELSE excluded.retention_ms END,
             gen = CASE WHEN on_ = 1 THEN gen ELSE gen + 1 END, by_ = CASE WHEN on_ = 1 THEN by_ ELSE excluded.by_ END,
             at = CASE WHEN on_ = 1 THEN at ELSE excluded.at END, on_ = 1, decided = 1, conf = conf + 1
           RETURNING *`,
          appId,
          chat,
          app.tenant,
          by,
          Date.now(),
          retentionMs ?? AMBIENT_RETENTION_MS,
          retentionMs ?? null,
        )
        .toArray()[0];
      return { ...ambientOf(row), fresh: was?.on_ !== 1 };
    });
  }

  /**
   * Undoes turning listening on in one chat just now, where the group could not be told: off, under
   * a new generation, and as though nobody had decided for it (so that recording on by default still
   * comes to it). Only where it is on under that very generation.
   */
  async undoChatAmbient(appId: string, chat: string, gen: number): Promise<ChatAmbient | null> {
    // (Never a generation the group was told of: that one is on, whoever told it.)
    const row = this.ctx.storage.sql.exec("UPDATE chat_ambient SET on_ = 0, gen = gen + 1, decided = 0 WHERE app_id = ? AND chat = ? AND on_ = 1 AND gen = ? AND announced_gen < gen RETURNING *", appId, chat, gen).toArray()[0];
    return row ? ambientOf(row) : null;
  }

  /**
   * Turns listening off in one chat. The chat as it stands now, with its new generation; null where it
   * was not on. `decided`: a person turned it off (by the fixed words, the card's button, or as an
   * operator), and recording on by default never turns it on there again; not where it ended because
   * of something that happened (the bot taken out, the chat disbanded or opened to people from outside).
   */
  async disableChatAmbient(appId: string, chat: string, decided = true, gen?: number): Promise<ChatAmbient | null> {
    // (`gen`: only where it is on under that very generation: what was found of an older one ends nothing since.)
    const row = this.ctx.storage.sql.exec("UPDATE chat_ambient SET on_ = 0, gen = gen + 1, decided = ? WHERE app_id = ? AND chat = ? AND on_ = 1 AND (? IS NULL OR gen = ?) RETURNING *", decided ? 1 : 0, appId, chat, gen ?? null, gen ?? null).toArray()[0];
    return row ? ambientOf(row) : null;
  }

  /**
   * Turns recording on in one chat because the app does it by default: only where nobody decided for
   * the chat (it was never on, or it ended only because of something that happened). Checked here, as
   * it is changed, so that no late or repeated word of the bot being added turns it on again where a
   * person turned it off. "decided" where they did; the chat as it stands where it is on already.
   */
  async enableChatAmbientByDefault(appId: string, chat: string): Promise<ChatAmbient | "decided" | "not_allowed" | null> {
    const app = await this.feishuApp(appId);
    if (!app) return null;
    if (!app.ambient || !app.ambient_default) return "not_allowed";
    return this.ctx.storage.transactionSync(() => {
      const was = this.ctx.storage.sql.exec("SELECT * FROM chat_ambient WHERE app_id = ? AND chat = ?", appId, chat).toArray()[0];
      if (was && was.on_ === 1) return { ...ambientOf(was), fresh: false };
      if (was && was.decided !== 0) return "decided";
      const row = this.ctx.storage.sql
        .exec(
          `INSERT INTO chat_ambient (app_id, chat, tenant, on_, gen, by_, at, retention_ms, decided, announce) VALUES (?, ?, ?, 1, 1, '(default)', ?, ?, 0, (SELECT ambient_announce FROM feishu_apps WHERE app_id = ?1))
           ON CONFLICT(app_id, chat) DO UPDATE SET on_ = 1, gen = gen + 1, by_ = '(default)', at = excluded.at, retention_ms = excluded.retention_ms, conf = conf + 1, announce = excluded.announce
           RETURNING *`,
          appId,
          chat,
          app.tenant,
          Date.now(),
          AMBIENT_RETENTION_MS,
        )
        .toArray()[0];
      return { ...ambientOf(row), fresh: true };
    });
  }

  /** The group was told, on the card, that recording is on under this generation: from now on its messages are passed on. */
  async markAmbientAnnounced(appId: string, chat: string, gen: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("UPDATE chat_ambient SET announced_gen = ? WHERE app_id = ? AND chat = ? AND gen = ? AND on_ = 1 RETURNING 1", gen, appId, chat, gen).toArray().length > 0;
  }

  /**
   * The card for this generation went out, but the generation was ended (and nothing since) before that
   * was heard back: recorded all the same, so that its ending is said in the chat. The chat as it stands
   * now; null where it moved on since.
   */
  async markAmbientAnnouncedEnded(appId: string, chat: string, gen: number): Promise<ChatAmbient | null> {
    // (And its Brain owes taking the ending as told, until it confirms: asked again as any ending not confirmed is.)
    const row = this.ctx.storage.sql.exec("UPDATE chat_ambient SET announced_gen = ?, cleared_gen = MIN(cleared_gen, ?) WHERE app_id = ? AND chat = ? AND on_ = 0 AND gen = ? AND announce = 1 AND announced_gen < ? RETURNING *", gen, gen, appId, chat, gen + 1, gen).toArray()[0];
    return row ? ambientOf(row) : null;
  }

  /** The chat's Brain confirmed it is on under this generation, with who was in the chat: turning on is done. */
  async markAmbientReady(appId: string, chat: string, gen: number): Promise<boolean> {
    // (Only under a generation the group was told of.)
    return this.ctx.storage.sql.exec("UPDATE chat_ambient SET ready_gen = ? WHERE app_id = ? AND chat = ? AND gen = ? AND on_ = 1 AND announced_gen = ? RETURNING 1", gen, appId, chat, gen, gen).toArray().length > 0;
  }

  /**
   * Sets how long what is heard is kept, in a chat on under this very generation: for finishing a turning
   * on that was cut short. Null where it is no longer on under it (turned off, or on again, meanwhile).
   */
  async setAmbientRetention(appId: string, chat: string, gen: number, retentionMs: number | undefined, decided = false): Promise<ChatAmbient | "bad_retention" | null> {
    if (retentionMs !== undefined && (!Number.isInteger(retentionMs) || retentionMs < 3_600_000 || retentionMs > AMBIENT_RETENTION_MAX_MS)) return "bad_retention";
    // (`decided`: asked by a person, as turning it on by hand is: their decision for the chat, kept with it.)
    const row = this.ctx.storage.sql
      .exec(
        "UPDATE chat_ambient SET retention_ms = COALESCE(?, retention_ms), conf = conf + (CASE WHEN ? IS NULL THEN 0 ELSE 1 END), decided = CASE WHEN ? = 1 THEN 1 ELSE decided END WHERE app_id = ? AND chat = ? AND gen = ? AND on_ = 1 RETURNING *",
        retentionMs ?? null,
        retentionMs ?? null,
        decided ? 1 : 0,
        appId,
        chat,
        gen,
      )
      .toArray()[0];
    return row ? ambientOf(row) : null;
  }

  /** The chat's Brain confirmed it emptied what it kept, as told it was off under this generation. */
  async markAmbientCleared(appId: string, chat: string, gen: number, announcedGen?: number): Promise<void> {
    // (`announcedGen`: as the Brain was told it; a card heard back since owes it word again, not settled by this.)
    this.ctx.storage.sql.exec("UPDATE chat_ambient SET cleared_gen = MAX(cleared_gen, ?) WHERE app_id = ? AND chat = ? AND gen = ? AND on_ = 0 AND (? IS NULL OR announced_gen = ?)", gen, appId, chat, gen, announcedGen ?? null, announcedGen ?? null);
  }

  /** Listening in one chat, as it stands; null where it was never turned on. */
  async chatAmbient(appId: string, chat: string): Promise<ChatAmbient | null> {
    const row = this.ctx.storage.sql.exec("SELECT * FROM chat_ambient WHERE app_id = ? AND chat = ?", appId, chat).toArray()[0];
    return row ? ambientOf(row) : null;
  }

  /** Listening in each of some chats of one app, where it was ever turned on: one call for them all. */
  async chatAmbients(appId: string, chats: string[]): Promise<ChatAmbient[]> {
    return this.ctx.storage.sql.exec("SELECT * FROM chat_ambient WHERE app_id = ? AND chat IN (SELECT value FROM json_each(?))", appId, JSON.stringify(chats.slice(0, 500))).toArray().map(ambientOf);
  }

  /** The chats of one app where listening is on, each with its generation: none while the app may not listen. */
  async ambientChats(appId: string): Promise<{ chat: string; gen: number }[]> {
    // (Only where turning on is done: the group told, and its Brain on. Nothing is passed on before.)
    return this.ctx.storage.sql.exec<{ chat: string; gen: number }>("SELECT c.chat, c.gen FROM chat_ambient c JOIN feishu_apps a ON a.app_id = c.app_id WHERE c.app_id = ? AND c.on_ = 1 AND c.announced_gen = c.gen AND c.ready_gen = c.gen AND a.ambient = 1", appId).toArray();
  }

  /** Which Doubao app the people of one chat app are served with, if the operator set one. */
  async doubaoApp(chatAppId: string): Promise<DoubaoApp | null> {
    return (this.ctx.storage.sql.exec("SELECT * FROM doubao_apps WHERE chat_app_id = ?", chatAppId).toArray()[0] as unknown as DoubaoApp | undefined) ?? null;
  }

  /** Whether a chat app is paired at all: for those who need to know that and none of the rest. */
  async doubaoPaired(chatAppId: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM doubao_apps WHERE chat_app_id = ?", chatAppId).toArray().length > 0;
  }

  /**
   * Pairs a registered chat app with a Doubao app. Each setting is a new pairing with its own
   * version: an authorisation begun or given under an earlier one does not count under this one.
   */
  async setDoubaoApp(pair: Pick<DoubaoApp, "chat_connector" | "chat_app_id" | "app_id" | "app_secret" | "match">): Promise<DoubaoApp | null> {
    const chat = await this.feishuApp(pair.chat_app_id);
    if (!chat) return null;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO doubao_apps (chat_app_id, chat_connector, tenant, app_id, app_secret, match, version) VALUES (?, ?, ?, ?, ?, ?, ?)", pair.chat_app_id, pair.chat_connector, chat.tenant, pair.app_id, pair.app_secret, pair.match, crypto.randomUUID());
    return this.doubaoApp(pair.chat_app_id);
  }

  async removeDoubaoApp(chatAppId: string): Promise<boolean> {
    return this.ctx.storage.sql.exec("DELETE FROM doubao_apps WHERE chat_app_id = ? RETURNING chat_app_id", chatAppId).toArray().length > 0;
  }

  /**
   * Sets, for one registered app, how people's authorisations are obtained: which of Feishu's
   * token endpoints is used, and whether leave to renew (`offline_access`) is asked for. What is
   * not given is left as it is. Returns the settings, or nothing for an unknown app.
   */
  async setFeishuOauth(appId: string, change: { token_endpoint?: "v2" | "v3"; offline_access?: boolean; group_documents?: boolean }): Promise<{ token_endpoint: "v2" | "v3"; offline_access: boolean; group_documents: boolean } | null> {
    if (change.group_documents !== undefined && typeof change.group_documents !== "boolean") throw new Error("group_documents must be true or false");
    if (change.token_endpoint !== undefined && change.token_endpoint !== "v2" && change.token_endpoint !== "v3") throw new Error("token_endpoint must be v2 or v3");
    if (change.offline_access !== undefined && typeof change.offline_access !== "boolean") throw new Error("offline_access must be true or false");
    if (!(await this.feishuApp(appId))) return null;
    if (change.token_endpoint !== undefined) this.ctx.storage.sql.exec("UPDATE feishu_apps SET oauth_v2 = ? WHERE app_id = ?", change.token_endpoint === "v2" ? 1 : 0, appId);
    if (change.offline_access !== undefined) this.ctx.storage.sql.exec("UPDATE feishu_apps SET oauth_offline = ? WHERE app_id = ?", change.offline_access ? 1 : 0, appId);
    // Only a change counts: setting it to what it is leaves what was read under it as it was.
    if (change.group_documents !== undefined) this.ctx.storage.sql.exec("UPDATE feishu_apps SET group_documents = ?, group_documents_gen = group_documents_gen + 1 WHERE app_id = ? AND group_documents != ?", change.group_documents ? 1 : 0, appId, change.group_documents ? 1 : 0);
    const app = (await this.feishuApp(appId))!;
    return { token_endpoint: app.oauth_v2 ? "v2" : "v3", offline_access: Boolean(app.oauth_offline), group_documents: Boolean(app.group_documents) };
  }

  /** The apps whose events arrive over a connection we hold open. */
  async feishuLongConnectionApps(): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ app_id: string }>("SELECT app_id FROM feishu_apps WHERE transport = 'long_connection'").toArray().map((row) => row.app_id);
  }

  /** Forgets the app's token, but only if it is still this one: one renewed meanwhile is kept. */
  async forgetFeishuToken(appId: string, token: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE feishu_apps SET token = NULL, token_expires_at = NULL WHERE app_id = ? AND token = ?", appId, token);
  }

  async saveFeishuToken(appId: string, token: string, expiresAt: number): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE feishu_apps SET token = ?, token_expires_at = ? WHERE app_id = ?", token, expiresAt, appId);
  }

  /** Records that an external account (e.g. a GitHub login) is this tenant's user. */
  async linkIdentity(tenant: string, provider: string, externalId: string, userId: string): Promise<void> {
    this.#requireTenant(tenant);
    // "<system>:<account>" is how an account that is not linked to anyone is named, so no user is.
    // A link that already exists may be made again as it is, whatever it looks like.
    if (userId.includes(":") && (await this.resolveIdentity(tenant, provider, externalId)) !== userId) throw new Error("user_id cannot contain ':'");
    this.ctx.storage.sql.exec(
      "INSERT INTO identities (tenant, provider, external_id, user_id) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET user_id = excluded.user_id",
      tenant,
      provider,
      externalId,
      userId,
    );
  }

  /**
   * Lets a group chat work on a repository: tasks started in that chat are lent the tenant's
   * credential for that repository, as tasks started in the repository's own conversation are.
   * Without it a chat's tasks get no repository credential at all, since a chat can name any
   * repository. A chat may be let work on several, up to a fixed number; each is a link of its
   * own. One that is there already stays as it was made. Passing no repository removes them all.
   * `as`: what was verified of the chat and the repository as the link was made, and by whom.
   */
  async linkChatRepo(tenant: string, chat: string, repo: string | null, as: { by?: string; repo_id?: number; installation?: string; app_id?: string; tenant_key?: string } = {}): Promise<{ version: string; made: boolean } | undefined> {
    this.#requireTenant(tenant);
    const sql = this.ctx.storage.sql;
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(chat)) throw new Error("chat must be a chat id");
    // (Also where it was kept before: an earlier version of this code, brought back, reads that, and
    // must not find a link there that has been taken away since.)
    if (repo === null) {
      sql.exec("DELETE FROM chat_repo_links WHERE tenant=? AND chat=?",tenant,chat);
      sql.exec("DELETE FROM chat_repos WHERE tenant=? AND chat=?",tenant,chat);
      sql.exec("DELETE FROM chat_repos_gone");
      this.#directoryLinksChanged(tenant,chat);
      return;
    }
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must be owner/name");
    const name = repo.toLowerCase();
    const there = sql.exec<{ version: string }>("SELECT version FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", tenant, chat, name).toArray()[0];
    if (there) return { version: there.version, made: false };
    if (sql.exec("SELECT 1 FROM chat_repo_links WHERE tenant = ? AND chat = ?", tenant, chat).toArray().length >= MAX_CHAT_REPOS) throw new Error(`a chat can be linked to at most ${MAX_CHAT_REPOS} repositories; unlink one first`);
    const version = crypto.randomUUID();
    sql.exec(
      "INSERT INTO chat_repo_links (tenant, chat, repo, version, linked_at, linked_by, repo_id, installation, app_id, tenant_key, repo_id_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      tenant,
      chat,
      name,
      version,
      Date.now(),
      as.by ?? null,
      as.repo_id ?? null,
      as.installation ?? null,
      as.app_id ?? null,
      as.tenant_key ?? null,
      as.repo_id !== undefined ? "verified" : null,
    );
    this.#directoryLinksChanged(tenant,chat);
    return { version, made: true };
  }

  /**
   * Whether a lending still holds, asked as the credential is about to be handed over: the link it
   * is lent under is still that link (none for a repository's own conversation), and the
   * installation the credential was issued from is still this tenant's (none for a deployment's own
   * token). Both in one answer: nothing changes between the one and the other.
   */
  async lendingHolds(tenant: string, link: { chat: string; repo: string; version: string } | null, installation: string | null): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    // (Where the link was made for a repository under one installation, the credential is from that very one.)
    if (link && sql.exec("SELECT 1 FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ? AND version = ? AND (installation IS NULL OR installation = ?)", tenant, link.chat, link.repo.toLowerCase(), link.version, installation).toArray().length === 0) return false;
    if (installation !== null && sql.exec<{ tenant: string }>("SELECT tenant FROM github_installations WHERE installation_id = ?", installation).toArray()[0]?.tenant !== tenant) return false;
    return true;
  }

  /** Takes one of a chat's links away: that repository's, and (where it is said which) only that very link. Says whether one was there. */
  async unlinkChatRepo(tenant: string, chat: string, repo: string, version?: string): Promise<boolean> {
    this.#requireTenant(tenant);
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(chat)) throw new Error("chat must be a chat id");
    const sql = this.ctx.storage.sql;
    const gone = version === undefined
      ? sql.exec("DELETE FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ? RETURNING repo", tenant, chat, repo.toLowerCase()).toArray()
      : sql.exec("DELETE FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ? AND version = ? RETURNING repo", tenant, chat, repo.toLowerCase(), version).toArray();
    // (Also where it was kept before, as when all are taken away. What is noted of rows going is
    // of what an earlier version does, not of this.)
    if (gone.length > 0) sql.exec("DELETE FROM chat_repos WHERE tenant = ? AND chat = ? AND repo = ?", tenant, chat, repo.toLowerCase());
    sql.exec("DELETE FROM chat_repos_gone");
    if (gone.length) this.#directoryLinksChanged(tenant,chat);
    return gone.length > 0;
  }

  #directoryLinksChanged(tenant:string,chat:string) {
    if (!this.#directory || !directoryPilot(this.env,tenant)) return;
    this.#directory.registerLinkedGroup(scopeName({tenant,kind:"chat",id:chat}));
    this.ctx.waitUntil(this.#seeTo(Date.now()+1_000).catch(()=>undefined));
  }

  /** The repositories a chat's tasks may be lent a credential for (lowercase owner/name), each with its link as it was made. */
  async chatRepos(tenant: string, chat: string): Promise<ChatRepoLink[]> {
    return this.ctx.storage.sql
      .exec<ChatRepoLink>("SELECT repo, version, linked_at, linked_by, repo_id, installation, app_id, tenant_key, repo_id_source FROM chat_repo_links WHERE tenant = ? AND chat = ? ORDER BY linked_at, repo", tenant, chat)
      .toArray()
      .map((each) => ({ ...each }));
  }

  /**
   * An invitation to link a chat to a repository, or to take that link away: made where there is
   * something to confirm (no link yet and room for one; or a link to take away). While one for the
   * same chat, repository and purpose is open, that one is answered with, not another; and a chat
   * has only so many open at a time. One to take a link away is for that very link: where the link
   * has since been taken away and made anew, it is over, and another is made for the one there is.
   */
  async inviteChatLink(id: string, kind: "link" | "unlink", tenant: string, chat: string, repo: string, origin: { app_id: string; tenant_key: string; chat_name: string; session_key?: string; repo_id?: number }, now = Date.now()): Promise<{ id: string; until: number; made: boolean } | "linked" | "not_linked" | "full" | "busy"> {
    this.#requireTenant(tenant);
    if (!/^[A-Za-z0-9_-]{40,50}$/.test(id)) throw new Error("an invitation is named by a long random word");
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(chat)) throw new Error("chat must be a chat id");
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("repo must be owner/name");
    if (!origin.app_id || !origin.tenant_key) throw new Error("an invitation is for a chat verified through an app, of an organisation");
    // (Whoever confirms may never have seen the chat: they are told which it is, by its name.)
    if (!origin.chat_name?.trim()) throw new Error("an invitation is for a chat that can be named to whoever confirms");
    const sql = this.ctx.storage.sql;
    const name = repo.toLowerCase();
    sql.exec("DELETE FROM chat_link_invitations WHERE until < ?", now - 7 * 24 * 60 * 60_000);
    const links = sql.exec<{ repo: string; version: string; repo_id: number | null }>("SELECT repo, version, repo_id FROM chat_repo_links WHERE tenant = ? AND chat = ?", tenant, chat).toArray();
    const linked = links.find((each) => each.repo === name);
    if (kind === "link" && linked) return "linked";
    if (kind === "link" && links.length >= MAX_CHAT_REPOS) return "full";
    if (kind === "unlink" && !linked) return "not_linked";
    const of = kind === "unlink" ? linked!.version : null;
    // (With every visit of it: whoever has its page open can do nothing with it any more, and their token goes back now.)
    for (const stale of sql.exec<{ id: string }>("UPDATE chat_link_invitations SET until = ? WHERE tenant = ? AND chat = ? AND repo = ? AND kind = 'unlink' AND settled_at IS NULL AND until > ? AND link_version IS NOT ? RETURNING id", now, tenant, chat, name, now, kind === "unlink" ? of : "").toArray()) {
      this.#over("invitation = ?", stale.id, now);
      await this.#seeTo(now);
    }
    const open = sql.exec<{ id: string; repo: string; kind: string; until: number }>("SELECT id, repo, kind, until FROM chat_link_invitations WHERE tenant = ? AND chat = ? AND settled_at IS NULL AND until > ?", tenant, chat, now).toArray();
    const there = open.find((each) => each.repo === name && each.kind === kind);
    if (there) return { id: there.id, until: there.until, made: false };
    if (open.length >= MAX_OPEN_CHAT_LINK_INVITATIONS) return "busy";
    const until = now + CHAT_LINK_INVITATION_MS;
    // Which repository it is of, by GitHub's number: of a link to be taken away, the linked one's; of one to be made, what whoever asks found it to be among the tenant's (nothing where it is not one yet).
    const fixed = kind === "unlink" ? linked!.repo_id : Number.isSafeInteger(origin.repo_id) ? origin.repo_id! : null;
    // (A word of its own form: never one of those made for a single person's card.)
    const press = `${CHAT_LINK_PRESS}${crypto.randomUUID().replaceAll("-", "")}${crypto.randomUUID().replaceAll("-", "")}`;
    sql.exec("INSERT INTO chat_link_invitations (id, kind, tenant, chat, repo, app_id, tenant_key, created_at, until, chat_name, link_version, session_key, press, repo_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", id, kind, tenant, chat, name, origin.app_id, origin.tenant_key, now, until, origin.chat_name.trim().slice(0, 100), of, origin.session_key ?? null, press, fixed);
    return { id, until, made: true };
  }

  #invitation(id: string, now: number): ChatLinkInvitation | null {
    const row = this.ctx.storage.sql.exec<ChatLinkInvitation>("SELECT id, kind, tenant, chat, repo, app_id, tenant_key, until, chat_name, link_version, press, repo_id FROM chat_link_invitations WHERE id = ? AND settled_at IS NULL AND until > ?", id, now).toArray()[0];
    return row ? { ...row } : null;
  }

  /** Whether a chat has an invitation open for a repository and a purpose: for whatever waits on it. */
  async chatLinkInvited(tenant: string, chat: string, repo: string, kind: "link" | "unlink", now = Date.now()): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM chat_link_invitations WHERE tenant = ? AND chat = ? AND repo = ? AND kind = ? AND settled_at IS NULL AND until > ?", tenant, chat, repo.toLowerCase(), kind, now).toArray().length > 0;
  }

  /** An invitation, while it is open: not settled, and not past its time. */
  async chatLinkInvitation(id: string, now = Date.now()): Promise<ChatLinkInvitation | null> {
    return this.#invitation(id, now);
  }

  /** How an invitation ended, once it has: what was settled, or that its time ran out. Nothing while it is open, or of one that never was. */
  async chatLinkEnded(id: string, now = Date.now()): Promise<{ kind: "link" | "unlink"; outcome: string | null } | null> {
    const row = this.ctx.storage.sql.exec<{ kind: "link" | "unlink"; outcome: string | null; settled_at: number | null; until: number }>("SELECT kind, outcome, settled_at, until FROM chat_link_invitations WHERE id = ?", id).toArray()[0];
    return row && (row.settled_at !== null || row.until <= now) ? { kind: row.kind, outcome: row.settled_at !== null ? row.outcome : null } : null;
  }

  /** The open invitation whose card carries this word on its button; none for any other word. */
  async chatLinkInvitationPressed(press: string, now = Date.now()): Promise<ChatLinkInvitation | null> {
    if (!CHAT_LINK_PRESSED.test(press)) return null;
    const id = this.ctx.storage.sql.exec<{ id: string }>("SELECT id FROM chat_link_invitations WHERE press = ? AND settled_at IS NULL AND until > ?", press, now).toArray()[0]?.id;
    return id ? this.#invitation(id, now) : null;
  }

  /**
   * One opening of an invitation in a browser, about to sign in. An invitation can be opened many
   * times, by whoever has its address: none of that settles it. No more at a time than a few. A
   * visit is of the browser it began in (by the digest of a word only that browser was given), and
   * is over a few minutes on, whatever became of it.
   */
  async openChatLinkVisit(id: string, visit: string, verifier: string, browser: string, now = Date.now()): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    if (!/^[A-Za-z0-9_-]{40,50}$/.test(visit) || !/^[0-9a-f]{64}$/.test(browser) || !this.#invitation(id, now)) return false;
    // No more at a time than a few. Beginning one costs nothing and asks for nobody, so where there are that many, the
    // oldest that has not come back from signing in makes room: whoever only begins visits cannot keep others out.
    // (Those that have come back, each a sign-in someone made, are not put out; where all are such, this one waits.)
    if (sql.exec("SELECT 1 FROM chat_link_visits WHERE invitation = ? AND created_at > ?", id, now - CHAT_LINK_VISIT_MS).toArray().length >= MAX_CHAT_LINK_VISITS) {
      const oldest = sql.exec<{ visit: string }>("SELECT visit FROM chat_link_visits WHERE invitation = ? AND stage = 'opened' AND created_at > ? ORDER BY created_at, rowid LIMIT 1", id, now - CHAT_LINK_VISIT_MS).toArray()[0];
      if (!oldest) return false;
      sql.exec("DELETE FROM chat_link_visits WHERE visit = ?", oldest.visit);
    }
    sql.exec("INSERT INTO chat_link_visits (visit, invitation, verifier, created_at, stage, browser) VALUES (?, ?, ?, ?, 'opened', ?)", visit, id, verifier, now, browser);
    await this.#seeTo(now + CHAT_LINK_VISIT_MS);
    return true;
  }

  /** The browser of a visit came back from signing in: once, and only the browser it began in. With what the sign-in is finished with, and the invitation. */
  async returnChatLinkVisit(visit: string, browser: string, now = Date.now()): Promise<{ invitation: ChatLinkInvitation; verifier: string } | null> {
    const sql = this.ctx.storage.sql;
    // (One that has come back already is left as it is: the page shown then may be loaded again, and what it holds is still to be confirmed.)
    const row = sql.exec<{ invitation: string; verifier: string }>("UPDATE chat_link_visits SET stage = 'returned' WHERE visit = ? AND browser = ? AND stage = 'opened' AND created_at > ? RETURNING invitation, verifier", visit, browser, now - CHAT_LINK_VISIT_MS).toArray()[0];
    if (!row) return null;
    const invitation = this.#invitation(row.invitation, now);
    if (!invitation) return void (await this.endChatLinkVisit(visit)), null;
    return { invitation, verifier: row.verifier };
  }

  /**
   * A token GitHub issued for a visit, sealed: taken into keeping the moment there is one, before
   * anything else is waited for, and from then on it is this object's to give back. Kept apart
   * from the visit, so that it is given back whatever becomes of the visit: at the end of the
   * visit's time at the latest, and at once where the visit is over already (it ran out, or
   * someone else confirmed, while GitHub was being asked).
   */
  async keepChatLinkToken(visit: string, token: string, now = Date.now()): Promise<void> {
    const sql = this.ctx.storage.sql;
    const of = sql.exec<{ created_at: number }>("SELECT created_at FROM chat_link_visits WHERE visit = ? AND stage = 'returned' AND created_at > ?", visit, now - CHAT_LINK_VISIT_MS).toArray()[0];
    const at = of ? of.created_at + CHAT_LINK_VISIT_MS : now;
    sql.exec("INSERT INTO chat_link_tokens (visit, token, give_back_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET give_back_at = MIN(give_back_at, excluded.give_back_at)", visit, token, at);
    await this.#seeTo(at);
  }

  /** What is kept of a visit between the person being shown what they would confirm and their confirming: the word their page was given (by its digest), and which repository, by GitHub's number, they were shown; and the installation they were told confirming would connect to the tenant, if any. (It is good to confirm with only while its token is in keeping: see #held.) */
  async holdChatLinkVisit(visit: string, confirm: string, account: string, repoId: number, claim?: string, now = Date.now()): Promise<boolean> {
    return this.ctx.storage.sql.exec("UPDATE chat_link_visits SET stage = 'held', confirm = ?, account = ?, repo_id = ?, claim = ? WHERE visit = ? AND stage = 'returned' AND created_at > ? RETURNING visit", confirm, account, repoId, claim ?? null, visit, now - CHAT_LINK_VISIT_MS).toArray().length > 0;
  }

  #held(visit: string, confirm: string, browser: string, now: number): { invitation: ChatLinkInvitation; token: string; account: string; repo_id: number; claim: string | null } | null {
    const row = this.ctx.storage.sql
      .exec<{ invitation: string; token: string; account: string; repo_id: number; claim: string | null }>("SELECT v.invitation, kept.token, v.account, v.repo_id, v.claim FROM chat_link_visits v JOIN chat_link_tokens kept ON kept.visit = v.visit WHERE v.visit = ? AND v.stage = 'held' AND v.confirm = ? AND v.browser = ? AND v.created_at > ? AND kept.give_back_at > ?", visit, confirm, browser, now - CHAT_LINK_VISIT_MS, now)
      .toArray()[0];
    const invitation = row ? this.#invitation(row.invitation, now) : null;
    return row && invitation ? { invitation, token: row.token, account: row.account, repo_id: row.repo_id, claim: row.claim } : null;
  }

  /** A visit that is held, to whoever has the word its page was given, in the browser it began in. */
  async heldChatLinkVisit(visit: string, confirm: string, browser: string, now = Date.now()): Promise<{ invitation: ChatLinkInvitation; token: string; account: string; repo_id: number; claim: string | null } | null> {
    return this.#held(visit, confirm, browser, now);
  }

  /** A visit is over, however: nothing is kept of it, and its token (if it has one in keeping, now or by the time one comes) is to be given back at once. */
  async endChatLinkVisit(visit: string, now = Date.now()): Promise<void> {
    this.#over("visit = ?", visit, now);
    await this.#seeTo(now);
  }

  #over(which: "visit = ?" | "invitation = ?", name: string, now: number): void {
    const sql = this.ctx.storage.sql;
    sql.exec(`UPDATE chat_link_tokens SET give_back_at = MIN(give_back_at, ?) WHERE visit IN (SELECT visit FROM chat_link_visits WHERE ${which})`, now, name);
    sql.exec(`DELETE FROM chat_link_visits WHERE ${which}`, name);
  }

  /**
   * The person of a held visit confirmed, and what they confirm was checked again just now: the
   * invitation is settled, once, and in the same step the link is made (or taken away), with
   * nothing able to come between. Asked again in that step, of what is kept here: that the app the
   * chat was verified through is still the tenant's, and the installation the repository was seen
   * under too. Two who confirm the same invitation: one makes the link, the other finds the
   * invitation settled. A link there is already (made by other means meanwhile) is left as it
   * was. Taking away is of the very link the invitation was made for: another by that name is not
   * touched. Every visit of the invitation is over with it.
   *
   * An installation that is nobody's here yet is connected to the tenant in the same step, where
   * the one confirming was told it would be (`claim`) and this very step makes the link: only ever one
   * that is nobody's, at this very moment; one that has become another tenant's meanwhile is as
   * any other that is not this tenant's, and nothing is done.
   */
  /**
   * The one settlement of an invitation, however it was confirmed (a visit in a browser, a press
   * in the chat): within the caller's step. Everything that can have changed is looked at again
   * here. `claim`: the installation whoever confirms was told would be connected, if any; `visit`:
   * the visit this is the end of, where it is one. Null: nothing was done.
   */
  #settle(invitation: ChatLinkInvitation, seen: { repo_id: number; installation?: string; claim?: true; login: string }, claim: string | null, visit: string | undefined, now: number): { outcome: "linked" | "already" | "full" | "unlinked" | "changed"; invitation: ChatLinkInvitation; version?: string; claimed?: true } | null {
    const sql = this.ctx.storage.sql;
    if (sql.exec<{ tenant: string }>("SELECT tenant FROM feishu_apps WHERE app_id = ?", invitation.app_id).toArray()[0]?.tenant !== invitation.tenant) return null;
    const owner = seen.installation !== undefined ? sql.exec<{ tenant: string }>("SELECT tenant FROM github_installations WHERE installation_id = ?", seen.installation).toArray()[0]?.tenant : undefined;
    const claiming = seen.installation !== undefined && owner === undefined && seen.claim === true && invitation.kind === "link" && claim === seen.installation;
    if (seen.installation !== undefined && owner !== invitation.tenant && !claiming) return null;
    // (They were told it would be connected, and it is somebody's by now, this tenant's or not: what they were
    // shown is no longer what would be done. Nothing is, and the invitation is theirs to open again.)
    if (claim !== null && !claiming) return null;
    // (Nor is one connected for a repository an operator has meanwhile given, by name, to another tenant.)
    if (claiming && sql.exec("SELECT 1 FROM github_repos WHERE repo = ? AND tenant != ?", invitation.repo, invitation.tenant).toArray().length > 0) return null;
    const there = sql.exec<{ version: string; repo_id_source: string | null }>("SELECT version, repo_id_source FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", invitation.tenant, invitation.chat, invitation.repo).toArray()[0];
    // (A link whose repository number was only worked out later is the operator's to take away, however it was asked for.)
    if (invitation.kind === "unlink" && there && there.version === invitation.link_version && there.repo_id_source !== "verified") return null;
    let outcome: "linked" | "already" | "full" | "unlinked" | "changed";
    let version: string | undefined = there?.version;
    if (invitation.kind === "unlink") {
      if (there && there.version !== invitation.link_version) outcome = "changed";
      else {
        sql.exec("DELETE FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", invitation.tenant, invitation.chat, invitation.repo);
        sql.exec("DELETE FROM chat_repos WHERE tenant = ? AND chat = ? AND repo = ?", invitation.tenant, invitation.chat, invitation.repo);
        sql.exec("DELETE FROM chat_repos_gone");
        outcome = "unlinked";
        version = undefined;
      }
    } else if (there && claiming) return null; // (A link there already is of something else than what they were shown: nothing is done, and nothing connected.)
    else if (there) outcome = "already";
    else if (sql.exec("SELECT 1 FROM chat_repo_links WHERE tenant = ? AND chat = ?", invitation.tenant, invitation.chat).toArray().length >= MAX_CHAT_REPOS) outcome = "full";
    else {
      version = crypto.randomUUID();
      sql.exec("INSERT INTO chat_repo_links (tenant, chat, repo, version, linked_at, linked_by, repo_id, installation, app_id, tenant_key, repo_id_source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'verified')", invitation.tenant, invitation.chat, invitation.repo, version, now, `github:${seen.login}`, seen.repo_id, seen.installation ?? null, invitation.app_id, invitation.tenant_key);
      outcome = "linked";
    }
    const claimed = claiming && outcome === "linked";
    if (claimed) sql.exec("INSERT INTO github_installations (installation_id, tenant) VALUES (?, ?)", seen.installation, invitation.tenant);
    if (outcome==="linked" || outcome==="unlinked") this.#directoryLinksChanged(invitation.tenant,invitation.chat);
    // (Full: nothing was done, and the invitation stays open for when there is room; only this visit is over.)
    if (outcome === "full") visit !== undefined && this.#over("visit = ?", visit, now);
    else {
      // (Settled, and in the same step due to be told to the chat, however it was settled: what waits there has its
      // condition asked again, and, where something was done, the chat is told what and on whose word. Kept here
      // until it has been, so that it is told however this request ends.)
      sql.exec("UPDATE chat_link_invitations SET settled_at = ?, settled_by = ?, outcome = ?, version = ?, tell_at = ? WHERE id = ?", now, seen.login, outcome, version ?? null, now, invitation.id);
      this.#over("invitation = ?", invitation.id, now);
    }
    return { outcome, invitation, ...(version ? { version } : {}), ...(claimed ? { claimed: true as const } : {}) };
  }

  async settleChatLink(visit: string, confirm: string, browser: string, seen: { repo_id: number; installation?: string; claim?: true; login: string }, now = Date.now()): Promise<{ outcome: "linked" | "already" | "full" | "unlinked" | "changed"; invitation: ChatLinkInvitation; version?: string; claimed?: true } | null> {
    const settled = this.ctx.storage.transactionSync(() => {
      const held = this.#held(visit, confirm, browser, now);
      if (!held) return null;
      const { invitation } = held;
      return this.#settle(invitation, seen, held.claim, visit, now);
    });
    await this.#seeTo(now);
    return settled;
  }

  /**
   * Settles an invitation on a press of its card's button: by someone whom GitHub has just said,
   * to their own token, administers the repository (the caller asked; see linkPressed). Only one
   * whose repository was fixed by GitHub's number when it was made, and is that one still; and
   * never one that would connect an installation. The same settlement as a visit's, in one step.
   */
  async settleChatLinkPressed(id: string, seen: { repo_id: number; installation?: string; login: string }, now = Date.now()): Promise<{ outcome: "linked" | "already" | "full" | "unlinked" | "changed"; invitation: ChatLinkInvitation; version?: string } | null> {
    const settled = this.ctx.storage.transactionSync(() => {
      const invitation = this.#invitation(id, now);
      if (!invitation || invitation.repo_id === null || invitation.repo_id !== seen.repo_id) return null;
      return this.#settle(invitation, { repo_id: seen.repo_id, ...(seen.installation !== undefined ? { installation: seen.installation } : {}), login: seen.login }, null, undefined, now);
    });
    await this.#seeTo(now);
    return settled;
  }

  /** The alarm is set for no later than this. */
  async #seeTo(at: number): Promise<void> {
    const set = await this.ctx.storage.getAlarm();
    if (set === null || set > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Sees to what is due. Visits past their time are over. Each token whose time to be given back
   * has come is given back to GitHub, and only when GitHub has it for no good is nothing kept of
   * it. Where that is not known, that token (and it alone) is tried again a little later, a few
   * times; after that it is removed all the same, with a note of why it was not given back (never
   * the token, nor whose). The alarm is then set for the earliest thing still due.
   */
  async alarm(): Promise<void> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    for (const past of sql.exec<{ visit: string }>("SELECT visit FROM chat_link_visits WHERE created_at <= ?", now - CHAT_LINK_VISIT_MS).toArray()) this.#over("visit = ?", past.visit, now);
    for (const due of sql.exec<{ visit: string; token: string; tries: number }>("SELECT visit, token, tries FROM chat_link_tokens WHERE give_back_at <= ?", now).toArray()) {
      const how = await openForVisit(this.env, due.visit, due.token).then((token) => giveBack(this.env, token), () => "unsealed");
      if (how === "done") sql.exec("DELETE FROM chat_link_tokens WHERE visit = ?", due.visit);
      // (Also what could not be unsealed: the key it is sealed with may be missing or wrong only for now.)
      else if (due.tries + 1 >= CHAT_LINK_TOKEN_TRIES) {
        console.log(JSON.stringify({ chat_link_token: "not_given_back", why: how }));
        sql.exec("DELETE FROM chat_link_tokens WHERE visit = ?", due.visit);
      } else sql.exec("UPDATE chat_link_tokens SET tries = tries + 1, give_back_at = ? WHERE visit = ?", Date.now() + CHAT_LINK_TOKEN_RETRY_MS, due.visit);
    }
    // What came of an invitation is told to the chat's Brain: whatever waits there on that link has its condition asked
    // again, and the chat is told, in fixed words, under a name that is the invitation's (told twice, it is said once).
    // Tried again a little later where the Brain could not be told, a number of times.
    for (const due of sql.exec<{ id: string; tenant: string; chat: string; app_id: string; repo: string; outcome: string; settled_by: string; session_key: string | null; tell_tries: number }>("SELECT id, tenant, chat, app_id, repo, outcome, settled_by, session_key, tell_tries FROM chat_link_invitations WHERE tell_at <= ?", now).toArray()) {
      const brain = this.env.BRAIN.getByName(`${due.tenant}:chat:${due.chat}`);
      const text = linkNotice(due.outcome, due.repo, due.settled_by);
      const told = await (async () => {
        await brain.conditionReported("feishu", linkSubject(due.repo), `${due.outcome}:${due.id}`);
        // (Said where it was asked for; where that is not known, or is no more, it is not said anywhere else.)
        // (An invitation from before it was kept where it was asked for: noted, and not tried again for that.)
        if (text !== undefined && !due.session_key) console.log(JSON.stringify({ chat_link: "not_announced", why: "no_conversation_kept" }));
        return text === undefined || !due.session_key || (await brain.announce(due.session_key, `chat-link:${due.id}`, text, { connector: "feishu", app_id: due.app_id, chat_id: due.chat })).ok;
      })().catch(() => false);
      if (told) sql.exec("UPDATE chat_link_invitations SET tell_at = NULL WHERE id = ?", due.id);
      else if (due.tell_tries + 1 >= CHAT_LINK_TELL_TRIES) {
        console.log(JSON.stringify({ chat_link: "not_told" }));
        sql.exec("UPDATE chat_link_invitations SET tell_at = NULL WHERE id = ?", due.id);
      } else sql.exec("UPDATE chat_link_invitations SET tell_tries = tell_tries + 1, tell_at = ? WHERE id = ?", Date.now() + CHAT_LINK_TOKEN_RETRY_MS, due.id);
    }
    // Watches waiting for GitHub's events (#223): looked at again, run out, said, and the operator's cards; apart, so
    // that nothing of it holds up the rest.
    try {
      await this.#waitingWatches(now);
    } catch (err) {
      console.log(JSON.stringify({ watch: "waiting_failed", kind: err instanceof Error ? err.name : typeof err }));
    }
    // Watches made before there were updates, given their kinds of update (RFC #231 §5): apart, as the above.
    try {
      await this.#updateChecks(now);
    } catch (err) {
      console.log(JSON.stringify({ watch: "update_checks_failed", kind: err instanceof Error ? err.name : typeof err }));
    }
    // What was opened, handed on to the chats that watch: after everything above, apart, so that it never holds that up.
    let more = false;
    try {
      more = await this.#handOn(now);
    } catch (err) {
      console.log(JSON.stringify({ watch: "hand_on_failed", kind: err instanceof Error ? err.name : typeof err }));
    }
    if (guidanceEnabled(this.env)) await this.#setup.due();
    const next = sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM (SELECT MIN(give_back_at) AS at FROM chat_link_tokens UNION ALL SELECT MIN(created_at) + ? FROM chat_link_visits UNION ALL SELECT MIN(tell_at) FROM chat_link_invitations UNION ALL SELECT MIN(next_at) FROM watch_handoffs UNION ALL SELECT MIN(received_at) FROM watch_intake WHERE done = 0)", CHAT_LINK_VISIT_MS).one().at;
    // (And the waiting watches' own times, apart: SQLite takes only so many parts in one compound SELECT.)
    const oauthNext = sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_oauth_credentials'").toArray().length ? await this.#renew.due() : null;
    const identityNext = await this.#deliverLinkNotices(now);
    const waits = [
      this.#directory ? await this.#backfillDirectory() : null,
      await this.#backfillTimers(),
      identityNext,
      oauthNext,
      expireOAuthAttempts(sql, now),
      guidanceEnabled(this.env) ? this.#setup.next() : null,
      sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM installation_checks").one().at,
      sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM watch_notices").one().at,
      sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM watch_update_checks").one().at,
      sql.exec<{ at: number | null }>("SELECT MIN(until) AS at FROM chat_repo_watches WHERE status = 'waiting'").one().at,
      // (A card with something to do: when, by the same condition its batch is taken by; one something changed for,
      // maybe while this ran, at once, whatever wake-up was asked for meanwhile.)
      guidanceEnabled(this.env) ? null : sql.exec<{ at: number | null }>("SELECT MIN(CASE WHEN dirty = 1 THEN 0 ELSE next_at END) AS at FROM setup_cards WHERE dirty = 1 OR state IN ('pending', 'retired') OR (state = 'sent' AND tries > 0)").one().at,
    ].filter((each): each is number => each !== null);
    const soonest = [next, ...waits].filter((each): each is number => each !== null);
    const nextAt = soonest.length > 0 ? Math.min(...soonest) : null;
    if (more) await this.ctx.storage.setAlarm(Date.now());
    else if (nextAt !== null) await this.ctx.storage.setAlarm(Math.max(nextAt, Date.now() + (sql.exec("SELECT 1 FROM watch_intake WHERE done = 0 LIMIT 1").toArray().length > 0 ? 1_000 : 0)));
  }

  // ------------------------------------------------------------------ watching repositories (RFC #201)

  /**
   * Sets which kinds of what is opened in a repository a chat watches (all of them, as now wanted: a kind left out
   * is no longer watched). A kind already watched keeps when it began; one watched anew, or again after it ended,
   * begins now. "full" where the chat already watches as many other repositories as it may.
   */
  async setRepoWatch(tenant: string, chat: string, dest: { connector: string; app_id: string; tenant_key: string | null }, repo: { id: number; name: string }, kinds: WatchKind[], by: string): Promise<"ok" | "full"> {
    const set = await this.watchRepo(tenant, chat, dest, repo, Object.fromEntries(kinds.map((kind) => [kind, { ok: true }])) as Partial<Record<WatchKind, WatchReach>>, by);
    return set === "full" ? "full" : "ok";
  }

  /**
   * Sets which kinds of what is opened in a repository a chat watches, as now wanted (a kind left out is no longer
   * watched), each as GitHub's word of it reaches here: a kind it reaches is watched (one already watched keeps when it
   * began); one it does not yet is kept waiting for that (#223), until seven days from this request. `call`: the tool
   * call it was asked in; the same call made again changes no wait's end. Every repository with a kind watched or
   * waiting counts among those a chat may watch. In one step with what is to be said of it.
   */
  async watchRepo(tenant: string, chat: string, dest: { connector: string; app_id: string; tenant_key: string | null }, repo: { id: number; name: string }, reach: Partial<Record<WatchKind, WatchReach>>, by: string, call?: string, keep = false, ifUnchosen?: { bases: BaseKind[] }): Promise<"full" | "chosen" | Partial<Record<WatchKind, "active" | "started" | "waiting">>> {
    this.#requireTenant(tenant);
    const kinds = Object.keys(reach) as WatchKind[];
    if (!/^[A-Za-z0-9_-]{1,100}$/.test(chat)) throw new Error("chat must be a chat id");
    if (!Number.isSafeInteger(repo.id) || !/^[\w.-]+\/[\w.-]+$/.test(repo.name)) throw new Error("a repository is watched by GitHub's number for it and its name");
    if (kinds.length === 0 || kinds.some((each) => !WATCH_KINDS.includes(each))) throw new Error(`kinds are ${WATCH_KINDS.join(", ")}`);
    const sql = this.ctx.storage.sql;
    const result = this.ctx.storage.transactionSync(() => {
      const now = Date.now();
      sql.exec("DELETE FROM watch_calls WHERE at < ?", now - WATCH_WAIT_MS);
      const again = call !== undefined && sql.exec("SELECT 1 FROM watch_calls WHERE tenant = ? AND chat = ? AND call = ?", tenant, chat, call).toArray().length > 0;
      // (Written by the background only where nothing changed since it looked: nobody chose, and the watch it read still
      // stands, every base kind it read. Compared, then written, in this one step; else nothing is written.)
      if (ifUnchosen) {
        const chosen = sql.exec("SELECT 1 FROM watch_updates_chosen WHERE tenant = ? AND chat = ? AND repo_id = ?", tenant, chat, repo.id).toArray().length > 0;
        const standing = sql.exec<{ kind: string }>("SELECT kind FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND status = 'active'", tenant, chat, repo.id).toArray().map((each) => each.kind);
        if (chosen || ifUnchosen.bases.length === 0 || ifUnchosen.bases.some((each) => !standing.includes(each))) return "chosen" as const;
      }
      const others = sql.exec<{ n: number }>("SELECT COUNT(DISTINCT repo_id) AS n FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND status IN ('active', 'waiting') AND repo_id != ?", tenant, chat, repo.id).one().n;
      if (others >= MAX_WATCHED_REPOS) return "full" as const;
      // (Only a call that set something is kept as made.)
      if (call !== undefined) sql.exec("INSERT OR IGNORE INTO watch_calls (tenant, chat, call, at) VALUES (?, ?, ?, ?)", tenant, chat, call, now);
      // (Every change of the rows, then what the cards they were and are counted on say: see #rowsChange.)
      return this.#rowsChange(tenant, chat, repo.id, () => {
      // (Kinds not asked for are taken away, unless only some are being given: then the rest stay as they are.)
      if (!keep) sql.exec(`DELETE FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND kind NOT IN (${kinds.map(() => "?").join(", ")})`, tenant, chat, repo.id, ...kinds);
      // (Set by someone, with whatever kinds of update they chose, none too: from now on as chosen, never by default.)
      if (!keep) sql.exec("INSERT OR IGNORE INTO watch_updates_chosen (tenant, chat, repo_id) VALUES (?, ?, ?)", tenant, chat, repo.id);
      const out: Partial<Record<WatchKind, "active" | "started" | "waiting">> = {};
      // (Kinds that waited and are watched from this request on: said to have started, by the system, as the alarm's are.)
      const startedNow: { kind: WatchKind; id: string }[] = [];
      // (Each row keeps what its own kind lacks; which operator's card it is counted on is made out after, see #recard.)
      const newlyWaiting: { kind: WatchKind; id: string; reach: Extract<WatchReach, { waiting: unknown }>["waiting"] }[] = [];
      for (const kind of kinds) {
        const was = sql.exec<{ status: string; watch_id: string; until: number | null; card: string | null }>("SELECT status, watch_id, until, card FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND kind = ?", tenant, chat, repo.id, kind).toArray()[0];
        const asked = reach[kind]!;
        const where = [dest.connector, dest.app_id, dest.tenant_key, repo.name.toLowerCase(), tenant, chat, repo.id, kind] as const;
        // (One watched already goes on as it is: what is said of it, as ever, is looked at as it is said.)
        if (was?.status === "active") {
          sql.exec("UPDATE chat_repo_watches SET connector = ?, app_id = ?, tenant_key = ?, repo = ? WHERE tenant = ? AND chat = ? AND repo_id = ? AND kind = ?", ...where);
          out[kind] = "active";
          continue;
        }
        if ("ok" in asked) {
          // (Waiting until now, or ended, or new: watched from now. A new one, or one after it ended, is a new watch.)
          const id = was?.status === "waiting" ? was.watch_id : crypto.randomUUID();
          sql.exec(
            `INSERT INTO chat_repo_watches (tenant, chat, connector, app_id, tenant_key, repo_id, repo, kind, enabled_at, by_, status, watch_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)
             ON CONFLICT (tenant, chat, repo_id, kind) DO UPDATE SET connector = excluded.connector, app_id = excluded.app_id, tenant_key = excluded.tenant_key, repo = excluded.repo, enabled_at = excluded.enabled_at, by_ = excluded.by_,
               status = 'active', ended_reason = NULL, ended_at = NULL, watch_id = excluded.watch_id, installation = NULL, gap = NULL, who = NULL, told = NULL, card = NULL, until = NULL`,
            tenant, chat, dest.connector, dest.app_id, dest.tenant_key, repo.id, repo.name.toLowerCase(), kind, now, by, id,
          );
          out[kind] = was?.status === "waiting" ? "started" : "active";
          if (was?.status === "waiting") {
            startedNow.push({ kind, id });
            this.#tookEffect(was.card);
          }
          continue;
        }
        const waiting = asked.waiting;
        if (was?.status === "waiting") {
          // (Asked for again: waiting on what is missing now, for seven days from this request; the same call made again, until when it was.)
          sql.exec("UPDATE chat_repo_watches SET connector = ?, app_id = ?, tenant_key = ?, repo = ?, installation = ?, gap = ?, who = ?, until = ? WHERE tenant = ? AND chat = ? AND repo_id = ? AND kind = ?",
            dest.connector, dest.app_id, dest.tenant_key, repo.name.toLowerCase(), waiting.installation, JSON.stringify(waiting.gap), JSON.stringify(waiting.who), again ? was.until : now + WATCH_WAIT_MS, tenant, chat, repo.id, kind);
        } else {
          const id = crypto.randomUUID();
          sql.exec(
            `INSERT INTO chat_repo_watches (tenant, chat, connector, app_id, tenant_key, repo_id, repo, kind, enabled_at, by_, status, watch_id, installation, gap, who, told, card, until) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (tenant, chat, repo_id, kind) DO UPDATE SET connector = excluded.connector, app_id = excluded.app_id, tenant_key = excluded.tenant_key, repo = excluded.repo, enabled_at = excluded.enabled_at, by_ = excluded.by_,
               status = 'waiting', ended_reason = NULL, ended_at = NULL, watch_id = excluded.watch_id, installation = excluded.installation, gap = excluded.gap, who = excluded.who, told = excluded.told, card = excluded.card, until = excluded.until`,
            tenant, chat, dest.connector, dest.app_id, dest.tenant_key, repo.id, repo.name.toLowerCase(), kind, now, by, id, waiting.installation, JSON.stringify(waiting.gap), JSON.stringify(waiting.who), JSON.stringify(waiting.who), null, now + WATCH_WAIT_MS,
          );
          newlyWaiting.push({ kind, id, reach: waiting });
        }
        // (Never looked at by the alarm yet: a delivery from GitHub may bring its first look forward at once.)
        sql.exec("INSERT OR IGNORE INTO installation_checks (installation, state, checked_at, next_at) VALUES (?, 'ok', 0, ?)", waiting.installation, now + WAIT_LOOKS_MS[0]);
        if (guidanceEnabled(this.env) && waiting.setup) {
          this.#setup.sql.exec(`INSERT OR REPLACE INTO capability_watch_gaps(watch_id,result) SELECT watch_id,? FROM chat_repo_watches
            WHERE tenant=? AND chat=? AND repo_id=? AND kind=? AND status='waiting'`,JSON.stringify(waiting.setup),tenant,chat,repo.id,kind);
          if (dest.tenant_key && by) this.#setup.requester({tenant, repo:repo.name, id:repo.id, installation:waiting.installation},
            {scope:scopeName({kind:"chat",tenant,id:chat}),app:dest.app_id,org:dest.tenant_key,person:by},waiting.setup.state);
          this.#setup.wake(waiting.installation);
        }
        out[kind] = "waiting";
      }
      if (startedNow.length > 0) this.#notice({ tenant, chat, connector: dest.connector, app_id: dest.app_id, tenant_key: dest.tenant_key, repo_id: repo.id, repo: repo.name.toLowerCase() }, "started", { kinds: startedNow.map((each) => each.kind) }, startedNow.map((each) => each.id));
      // What is missing, said in the chat by the system, as it may be when it is said: one notice for what began to wait now.
      // (Each layer of what is missing said apart: what the App lacks, for whoever runs the service; what only this installation lacks, for its owner.)
      if (newlyWaiting.length > 0) {
        const layer = (who: "operator" | "installation_owner") => {
          const of = newlyWaiting.filter((each) => each.reach.who.includes(who));
          return of.length === 0 ? undefined : { kinds: of.map((each) => each.kind), gap: [...new Set(of.flatMap((each) => each.reach.gap))].sort() };
        };
        const first = newlyWaiting[0].reach;
        this.#notice({ tenant, chat, connector: dest.connector, app_id: dest.app_id, tenant_key: dest.tenant_key, repo_id: repo.id, repo: repo.name.toLowerCase() }, "waiting", { kinds: newlyWaiting.map((each) => each.kind), operator: layer("operator"), owner: layer("installation_owner"), page: first.page, account: first.account, settings: first.settings, watching_ids: sql.exec<{ watch_id: string }>("SELECT watch_id FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND status = 'active'", tenant, chat, repo.id).toArray().map((each) => each.watch_id) }, newlyWaiting.map((each) => each.id));
      }
      return out;
      });
    });
    await this.#seeTo(Date.now());
    return result;
  }

  /**
   * A watch that waited for whoever runs the service started, however it came to (looked at by the alarm, or asked for
   * again): noted on that gap's cards in the same step, for what they say once none waits on it any more (see #setupCards).
   */
  #tookEffect(card: string | null): void {
    if (card) this.ctx.storage.sql.exec("UPDATE setup_cards SET started = 1 WHERE gap = ?", card);
    this.#cardsChanged([card]);
  }

  /**
   * Which operator's card a chat's waiting rows of a repository are counted on, made out anew from the rows as they are,
   * within the caller's step, after any change to them: what the App itself lacks, of everything they wait on for
   * whoever runs the service (none for the rest); a card for that put before each contact; and the cards they were and
   * are counted on marked to be looked at again (how many wait on them may have changed). One rule, whatever changed.
   */
  #recard(tenant: string, chat: string, repoId: number): void {
    const sql = this.ctx.storage.sql;
    const were = sql.exec<{ card: string | null }>("SELECT DISTINCT card FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND card IS NOT NULL", tenant, chat, repoId).toArray().map((each) => each.card);
    const rows = sql.exec<{ who: string | null; gap: string | null }>("SELECT who, gap FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND status = 'waiting'", tenant, chat, repoId).toArray();
    const operator = rows.filter((each) => String(each.who ?? "").includes("operator"));
    const key = operator.length === 0 ? null : JSON.stringify([...new Set(operator.flatMap((each) => (each.gap ? (JSON.parse(each.gap) as string[]) : [])))].sort());
    sql.exec("UPDATE chat_repo_watches SET card = CASE WHEN status = 'waiting' AND who LIKE '%operator%' THEN ? ELSE NULL END WHERE tenant = ? AND chat = ? AND repo_id = ?", key, tenant, chat, repoId);
    if (key) for (const contact of this.#contacts()) sql.exec("INSERT OR IGNORE INTO setup_cards (gap, contact, state, next_at, made) VALUES (?, ?, 'pending', ?, ?)", key, contact, Date.now(), Date.now());
    this.#cardsChanged([...were, key]);
  }

  /** What these operator's cards say may have changed: each sent one of them is looked at again, at once (see the alarm). */
  #cardsChanged(gaps: (string | null)[]): void {
    for (const gap of new Set(gaps.filter((each): each is string => each !== null))) this.ctx.storage.sql.exec("UPDATE setup_cards SET dirty = 1 WHERE state = 'sent' AND gap = ?", gap);
  }

  /**
   * Changes a chat's watches (of one repository, or all of them), within the caller's step, and then what the operator's
   * cards say: the cards they were counted on before and those they are counted on after (see #recard) are looked at
   * again. Every change of rows goes through here, so that no card is left saying what no longer is.
   */
  #rowsChange<T>(tenant: string, chat: string, repoId: number | undefined, change: () => T): T {
    const were = this.#cardsOf(tenant, chat, repoId);
    const done = change();
    if (repoId !== undefined) this.#recard(tenant, chat, repoId);
    this.#cardsChanged(were);
    return done;
  }

  /** When an installation is looked at next changed: the cards of what waits on it say when, and are looked at again. */
  #nextLookMoved(installation: string): void {
    this.#cardsChanged(this.ctx.storage.sql.exec<{ card: string }>("SELECT DISTINCT card FROM chat_repo_watches WHERE status = 'waiting' AND installation = ? AND card IS NOT NULL", installation).toArray().map((each) => each.card));
  }

  /** The cards a chat's watches (of one repository, or all) are counted on now. */
  #cardsOf(tenant: string, chat: string, repoId?: number): string[] {
    return this.ctx.storage.sql.exec<{ card: string }>(`SELECT DISTINCT card FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND card IS NOT NULL${repoId === undefined ? "" : " AND repo_id = ?"}`, tenant, chat, ...(repoId === undefined ? [] : [repoId])).toArray().map((each) => each.card);
  }

  /** Keeps something to be said in a chat of its watches, within the caller's step: handed on by the alarm (see #waitingWatches). */
  #notice(at: { tenant: string; chat: string; connector: string; app_id: string; repo_id: number; repo: string; tenant_key?: string | null }, what: WatchNotice["what"], detail: Record<string, unknown>, ids: string[]): void {
    // (With the organisation the chat was watched in: what it is told is held to that, though no row of it is left.)
    this.ctx.storage.sql.exec("INSERT INTO watch_notices (id, tenant, chat, connector, app_id, repo_id, repo, what, detail, watch_ids, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", crypto.randomUUID(), at.tenant, at.chat, at.connector, at.app_id, at.repo_id, at.repo, what, JSON.stringify({ ...detail, tenant_key: at.tenant_key ?? null }), JSON.stringify(ids), Date.now());
  }

  /**
   * Ends the waiting watches that match, within the caller's step: each chat is told, once for each repository, by
   * `what` (with `detail`); kept in the same step, with where it is to be said and which watches it is of.
   */
  #endWaiting(where: string, args: unknown[], what: "over" | "notset", detail: Record<string, unknown>): void {
    const sql = this.ctx.storage.sql;
    const ended = sql.exec<{ tenant: string; chat: string; connector: string; app_id: string; tenant_key: string | null; repo_id: number; repo: string; kind: string; watch_id: string; gap: string | null; installation: string | null; card: string | null }>(`DELETE FROM chat_repo_watches WHERE status = 'waiting' AND ${where} RETURNING tenant, chat, connector, app_id, tenant_key, repo_id, repo, kind, watch_id, gap, installation, card`, ...args).toArray();
    // (The cards they were counted on: what they say has changed.)
    this.#cardsChanged(ended.map((each) => each.card));
    const by = new Map<string, typeof ended>();
    for (const each of ended) by.set(`${each.tenant}\n${each.chat}\n${each.repo_id}`, [...(by.get(`${each.tenant}\n${each.chat}\n${each.repo_id}`) ?? []), each]);
    for (const group of by.values()) {
      // (A wait that ran out where the last look at its installation found out nothing: said only to have run out.)
      const plain = what === "over" && sql.exec<{ state: string }>("SELECT state FROM installation_checks WHERE installation = ?", group[0].installation).toArray()[0]?.state !== "ok";
      // (What each kind lacked, by itself: what is said is of the kinds it is still said of, see stateNoticeOf.)
      const gaps = Object.fromEntries(group.map((each) => [each.kind, each.gap ? (JSON.parse(each.gap) as string[]) : []]));
      this.#notice(group[0], what, { ...detail, ...(what === "over" ? { plain } : {}), kinds: group.map((each) => each.kind), gaps }, group.map((each) => each.watch_id));
      this.#recard(group[0].tenant, group[0].chat, group[0].repo_id);
    }
  }

  /** Who of whoever runs this service is put before what the App itself lacks: in their chat app, by their id there. */
  async setOperatorContacts(contacts: { connector: string; app_id: string; open_id: string }[]): Promise<void> {
    if (contacts.some((each) => each.connector !== "feishu" || !/^cli_\w{1,60}$/.test(each.app_id) || !/^ou_\w{1,80}$/.test(each.open_id))) throw new Error("a contact is a Feishu app id and an open_id");
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM operator_contacts");
      for (const each of contacts) sql.exec("INSERT OR IGNORE INTO operator_contacts (connector, app_id, open_id) VALUES (?, ?, ?)", each.connector, each.app_id, each.open_id);
      if (guidanceEnabled(this.env)) this.#setup.sql.exec("UPDATE capability_installations SET next_at=MIN(next_at,?)",Date.now());
      const now = new Set(this.#contacts());
      // Cards to whoever is no longer a contact: not sent, and one sent is told it is no longer theirs (and then let go).
      for (const card of sql.exec<{ gap: string; contact: string; state: string; message_id: string | null }>("SELECT gap, contact, state, message_id FROM setup_cards").toArray()) {
        // (A contact given back before anything was done of their card: theirs again, written over afresh, or sent.)
        if (now.has(card.contact)) {
          if (card.state === "retired") sql.exec("UPDATE setup_cards SET state = ?, shown = '', tries = 0, next_at = ?, dirty = 1 WHERE gap = ? AND contact = ?", card.message_id ? "sent" : "pending", Date.now(), card.gap, card.contact);
          continue;
        }
        if (card.state === "pending") sql.exec("DELETE FROM setup_cards WHERE gap = ? AND contact = ?", card.gap, card.contact);
        else sql.exec("UPDATE setup_cards SET state = 'retired', next_at = ? WHERE gap = ? AND contact = ?", Date.now(), card.gap, card.contact);
      }
      // And whoever is a contact now is put before each gap still waited on for whoever runs the service.
      for (const { gap } of sql.exec<{ gap: string }>("SELECT DISTINCT card AS gap FROM chat_repo_watches WHERE status = 'waiting' AND card IS NOT NULL").toArray()) {
        for (const contact of now) sql.exec("INSERT OR IGNORE INTO setup_cards (gap, contact, state, next_at, made) VALUES (?, ?, 'pending', ?, ?)", gap, contact, Date.now(), Date.now());
      }
    });
    await this.#seeTo(Date.now());
  }

  async operatorContacts(): Promise<{ connector: string; app_id: string; open_id: string }[]> {
    return this.ctx.storage.sql.exec<{ connector: string; app_id: string; open_id: string }>("SELECT connector, app_id, open_id FROM operator_contacts ORDER BY app_id, open_id").toArray().map((each) => ({ ...each }));
  }

  #contacts(): string[] {
    return this.ctx.storage.sql.exec<{ app_id: string; open_id: string }>("SELECT app_id, open_id FROM operator_contacts").toArray().map((each) => `${each.app_id}:${each.open_id}`);
  }

  /** Whether a card for this gap was put before at least one contact, as the chat service said it took it. */
  async setupToldFor(gap: string[]): Promise<boolean> {
    // (Only of whoever is a contact now.)
    return this.ctx.storage.sql.exec("SELECT 1 FROM setup_cards c JOIN operator_contacts o ON c.contact = o.app_id || ':' || o.open_id WHERE c.gap = ? AND c.state = 'sent' LIMIT 1", JSON.stringify(gap)).toArray().length > 0;
  }

  /**
   * GitHub said something changed for an installation (accepted permissions, suspended, given back, removed): each one
   * delivery once, by its id, for a day. It only brings the next look at that installation forward, no sooner than ten
   * seconds after the last, and changes nothing by itself.
   */
  async installationChanged(installation: string, delivery: string): Promise<"again" | "noted"> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const noted = this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM github_deliveries WHERE at < ?", now - 24 * 60 * 60_000);
      if (sql.exec("SELECT 1 FROM github_deliveries WHERE id = ?", delivery).toArray().length > 0) return "again" as const;
      sql.exec("INSERT INTO github_deliveries (id, at) VALUES (?, ?)", delivery, now);
      // (What was kept of the App itself is no longer taken for how it is: it may be what changed.)
      forgetAppSetup();
      if (guidanceEnabled(this.env)) this.#setup.wake(installation);
      sql.exec("UPDATE installation_checks SET next_at = MAX(?, checked_at + ?), prompted = 1 WHERE installation = ?", now, WAIT_LOOK_GAP_MS, installation);
      this.#nextLookMoved(installation);
      return "noted" as const;
    });
    await this.#seeTo(now);
    return noted;
  }

  /**
   * Watches waiting for GitHub's events (#223): each installation they wait on looked at once when due, however many
   * chats wait on it; a kind it now takes, in a chat that may still see the repository, is watched from then and the
   * chat told; what is missing told anew where it changed; waits past their day ended and their chats told; what is
   * to be said handed to each chat; and the operator's cards sent and kept up to date.
   */
  async #waitingWatches(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => this.#endWaiting("until <= ?", [now], "over", { plain: false }));
    const { installationState, appSetup } = await import("./connectors/github-app");
    const { waitingNow } = await import("./connectors/github-watch");
    for (const check of sql.exec<{ installation: string; tries: number; prompted: number }>("SELECT installation, tries, prompted FROM installation_checks WHERE next_at <= ? ORDER BY next_at LIMIT 10", now).toArray()) {
      const waiting = sql.exec<WaitingRow>("SELECT tenant, chat, connector, app_id, tenant_key, repo_id, repo, kind, watch_id, who, told, gap, card FROM chat_repo_watches WHERE status = 'waiting' AND installation = ?", check.installation).toArray().map((each) => ({ ...each }));
      if (waiting.length === 0) {
        sql.exec("DELETE FROM installation_checks WHERE installation = ?", check.installation);
        continue;
      }
      const owner = sql.exec<{ tenant: string }>("SELECT tenant FROM github_installations WHERE installation_id = ?", check.installation).toArray()[0]?.tenant;
      const state = await installationState(this.env, check.installation);
      const looked = Date.now();
      // (A look GitHub's word brought forward leaves the back-off where it was.)
      const step = check.prompted ? 0 : 1;
      const later = looked + WAIT_LOOKS_MS[Math.min(check.tries + step, WAIT_LOOKS_MS.length - 1)];
      if (state.state === "gone" || !owner) {
        this.ctx.storage.transactionSync(() => {
          this.#endWaiting("installation = ?", [check.installation], "notset", { why: "gone" });
          sql.exec("DELETE FROM installation_checks WHERE installation = ?", check.installation);
        });
        continue;
      }
      this.ctx.storage.transactionSync(() => this.#endWaiting("installation = ? AND tenant != ?", [check.installation, owner], "notset", { why: "gone" }));
      if (state.state !== "ok") {
        sql.exec("UPDATE installation_checks SET state = ?, checked_at = ?, next_at = ?, tries = tries + ?, prompted = 0 WHERE installation = ?", state.state, looked, later, step, check.installation);
        this.#nextLookMoved(check.installation);
        continue;
      }
      // (The App itself, asked only where something is missing, once for this look.)
      let declared: Awaited<ReturnType<typeof appSetup>> | null = null;
      const app = async () => (declared === null ? (declared = await appSetup(this.env)) : declared);
      // Each row looked at first (what can be found out takes a while), then every change of this look, and what is
      // to be said of it, kept in one step: a watch is never active without its word kept to be said.
      const ready: WaitingRow[] = [];
      const unseen: WaitingRow[] = [];
      const moved: { row: WaitingRow; who: string[]; gap: string[]; setup?:Readiness }[] = [];
      for (const row of waiting.filter((each) => each.tenant === owner)) {
        // By the same rule it was set by (kindState), where the chat may still see it and the installation it waited on
        // still covers it: started where it reaches; told anew who can turn it on where that changed; held, saying
        // nothing new and keeping who it was, where anything could not be found out.
        const now = await waitingNow(this.env, row.tenant, { connector: row.connector, app_id: row.app_id, chat: row.chat }, row.repo_id, row.repo, row.kind, check.installation, row.tenant_key, state, app);
        if (now === "ended") unseen.push(row);
        else if (now === "held" || now.state === "unknown") continue;
        else if (now.state === "reaches") ready.push(row);
        else moved.push({ row, who: [now.who], gap: now.gap, setup:now.setup });
      }
      this.ctx.storage.transactionSync(() => {
        for (const { row, who, gap, setup } of moved) {
          if (guidanceEnabled(this.env) && setup) this.#setup.sql.exec("INSERT OR REPLACE INTO capability_watch_gaps VALUES(?,?)",row.watch_id,JSON.stringify(setup));
          // (No longer counted on the operator's card once it is the installation's owner's to turn on.)
          const now2 = sql.exec<{ told: string | null }>("UPDATE chat_repo_watches SET who = ?, gap = ? WHERE watch_id = ? AND status = 'waiting' RETURNING told", JSON.stringify(who), JSON.stringify(gap), row.watch_id).toArray()[0];
          // (Told once, where it moved on from whoever runs the service to the installation's owner.)
          if (now2 && who[0] === "installation_owner" && String(now2.told ?? "").includes("operator")) {
            sql.exec("UPDATE chat_repo_watches SET told = ? WHERE watch_id = ?", JSON.stringify(who), row.watch_id);
            this.#notice(row, "more", { kinds: [row.kind], gap, who, page: state.html_url, account: state.account }, [row.watch_id]);
          }
        }
        for (const row of unseen) this.#endWaiting("watch_id = ?", [row.watch_id], "notset", { why: "unseen" });
        const started = new Map<string, { at: WaitingRow; kinds: WatchKind[]; ids: string[] }>();
        for (const row of ready) {
          const on = sql.exec("UPDATE chat_repo_watches SET status = 'active', enabled_at = ?, installation = NULL, gap = NULL, who = NULL, told = NULL, card = NULL, until = NULL WHERE watch_id = ? AND status = 'waiting' RETURNING watch_id", Date.now(), row.watch_id).toArray().length;
          if (on === 0) continue;
          // (Noted on the operator's card for that gap: what it says once none waits on it any more.)
          this.#tookEffect(row.card);
          const key = `${row.tenant}\n${row.chat}\n${row.repo_id}`;
          const was = started.get(key) ?? { at: row, kinds: [], ids: [] };
          started.set(key, { at: row, kinds: [...was.kinds, row.kind], ids: [...was.ids, row.watch_id] });
        }
        for (const each of started.values()) this.#notice(each.at, "started", { kinds: each.kinds }, each.ids);
        // (Which card each chat's rows of a repository are counted on, anew, for every one this look changed.)
        for (const row of new Map([...moved.map((each) => each.row), ...ready].map((each) => [`${each.tenant}\n${each.chat}\n${each.repo_id}`, each])).values()) this.#recard(row.tenant, row.chat, row.repo_id);
        sql.exec("UPDATE installation_checks SET state = 'ok', checked_at = ?, next_at = ?, tries = tries + ?, prompted = 0 WHERE installation = ?", looked, later, step, check.installation);
        this.#nextLookMoved(check.installation);
      });
    }
    // The operator's cards first: what a chat is told of them (that whoever runs the service was told) is as they went.
    if (!guidanceEnabled(this.env)) await this.#setupCards(now);
    // What is to be said, handed to each chat's Brain, which says it as it may be said when it is sent.
    for (const due of sql.exec<{ id: string; tenant: string; chat: string; connector: string; app_id: string; repo_id: number; repo: string; what: string; detail: string; watch_ids: string; tries: number }>("SELECT * FROM watch_notices WHERE next_at <= ? ORDER BY next_at LIMIT 50", now).toArray()) {
      const notice: WatchNotice = { id: due.id, repo_id: due.repo_id, repo: due.repo, what: due.what as WatchNotice["what"], detail: JSON.parse(due.detail), watch_ids: JSON.parse(due.watch_ids) };
      const handed = await this.env.BRAIN.getByName(`${due.tenant}:chat:${due.chat}`).watchState({ connector: due.connector, app_id: due.app_id, chat: due.chat }, notice).then(() => true, () => false);
      if (handed || due.tries + 1 >= WATCH_HANDOFF_TRIES) sql.exec("DELETE FROM watch_notices WHERE id = ?", due.id);
      else sql.exec("UPDATE watch_notices SET tries = tries + 1, next_at = ? WHERE id = ?", Date.now() + 30_000 * 2 ** due.tries, due.id);
    }

  }

  /**
   * The operator's cards: sent where due, to whoever is a contact now; written over where what they say changed (how
   * many chats wait on that gap, when it is next looked at), or once none waits on it any more (it took effect, or
   * nobody waits, or another gap's card stands for it); and told it is no longer theirs where its contact was replaced.
   */
  async #setupCards(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const { sendCardToPerson, updateCard } = await import("./connectors/feishu-api");
    const { appSetup } = await import("./connectors/github-app");
    const { setupCard } = await import("./connectors/github-watch");
    const contacts = new Set(this.#contacts());
    const waitingOn = (gap: string) => sql.exec<{ n: number }>("SELECT COUNT(DISTINCT tenant || ' ' || chat) AS n FROM chat_repo_watches WHERE status = 'waiting' AND card = ?", gap).one().n;
    const nextLook = (gap: string) => sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM installation_checks WHERE installation IN (SELECT installation FROM chat_repo_watches WHERE status = 'waiting' AND card = ?)", gap).one().at;
    const settings = async () => (await appSetup(this.env))?.settings ?? "https://github.com/settings/apps";
    // (Only cards with something to do, by the same condition the alarm wakes for them: then at most so many.)
    for (const card of sql.exec<{ gap: string; contact: string; state: string; message_id: string | null; shown: string; started: number; tries: number; next_at: number; made: number }>(`SELECT * FROM setup_cards WHERE ${CARD_DUE} ORDER BY next_at LIMIT 50`, now).toArray()) {
      const [appId, openId] = card.contact.split(":");
      const gap = JSON.parse(card.gap) as string[];
      // (Looked at now: anything changed for it from here on marks it again.)
      sql.exec("UPDATE setup_cards SET dirty = 0 WHERE gap = ? AND contact = ?", card.gap, card.contact);
      const forget = () => sql.exec("DELETE FROM setup_cards WHERE gap = ? AND contact = ?", card.gap, card.contact);
      if (card.state === "retired") {
        if (card.message_id) await updateCard(this.env, appId, card.message_id, setupCard(gap, await settings(), { retired: true })).catch(() => undefined);
        forget();
        continue;
      }
      // (Only whoever is a contact now: one replaced meanwhile is not sent anything.)
      if (!contacts.has(card.contact)) {
        forget();
        continue;
      }
      const n = waitingOn(card.gap);
      const next = nextLook(card.gap);
      const shown = n > 0 ? `${n}:${next === null ? "" : Math.floor(next / 60_000)}` : "";
      if (card.state === "pending") {
        if (card.next_at > now) continue;
        if (n === 0) {
          forget();
          continue;
        }
        const sent = await sendCardToPerson(this.env, appId, openId, `setup:${card.gap}:${card.contact}:${card.made}`, setupCard(gap, await settings(), { waiting: n, next })).then((id) => id, () => undefined);
        if (sent) sql.exec("UPDATE setup_cards SET state = 'sent', message_id = ?, shown = ?, tries = 0, next_at = 0 WHERE gap = ? AND contact = ?", sent, shown, card.gap, card.contact);
        else if (card.tries + 1 >= WATCH_HANDOFF_TRIES) forget();
        else sql.exec("UPDATE setup_cards SET tries = tries + 1, next_at = ? WHERE gap = ? AND contact = ?", Date.now() + 30_000 * 2 ** card.tries, card.gap, card.contact);
        continue;
      }
      if (shown === card.shown || !card.message_id || card.next_at > now) continue;
      // (Written over, or tried again later, a number of times, while it fails: then let go, so that a later gap of the same kind is told afresh.)
      const failed = () => {
        if (card.tries + 1 >= WATCH_HANDOFF_TRIES) forget();
        else sql.exec("UPDATE setup_cards SET tries = tries + 1, next_at = ? WHERE gap = ? AND contact = ?", Date.now() + 30_000 * 2 ** card.tries, card.gap, card.contact);
      };
      if (n > 0) {
        if (await updateCard(this.env, appId, card.message_id, setupCard(gap, await settings(), { waiting: n, next })).then(() => true, () => false)) sql.exec("UPDATE setup_cards SET shown = ?, tries = 0, next_at = 0 WHERE gap = ? AND contact = ?", shown, card.gap, card.contact);
        else failed();
        continue;
      }
      // None waits on it any more: it took effect (a chat's watch started by it), or another gap's card stands for it, or nobody waits.
      const other = sql.exec("SELECT 1 FROM setup_cards WHERE gap != ? AND contact = ? AND state != 'retired' LIMIT 1", card.gap, card.contact).toArray().length > 0;
      const how = card.started > 0 ? ({ done: true } as const) : other ? ({ superseded: true } as const) : ({ nobody: true } as const);
      if (await updateCard(this.env, appId, card.message_id, setupCard(gap, await settings(), how)).then(() => true, () => false)) forget();
      else failed();
    }
  }

  /** Notes what a repository's own webhook said of itself when GitHub last pinged it. */
  async notePing(repo: string, said: { events: string[]; active: boolean }): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO github_repo_pings (repo, events, active, at) VALUES (?, ?, ?, ?) ON CONFLICT (repo) DO UPDATE SET events = excluded.events, active = excluded.active, at = excluded.at", repo.toLowerCase(), JSON.stringify(said.events.slice(0, 100)), said.active ? 1 : 0, Date.now());
  }

  /** What a repository's own webhook last said of itself, and when: nothing where it was never pinged here. */
  async repoPing(repo: string): Promise<{ events: string[]; active: boolean; at: number } | null> {
    const row = this.ctx.storage.sql.exec<{ events: string; active: number; at: number }>("SELECT events, active, at FROM github_repo_pings WHERE repo = ?", repo.toLowerCase()).toArray()[0];
    return row ? { events: JSON.parse(row.events) as string[], active: row.active === 1, at: row.at } : null;
  }

  /**
   * Takes a chat's watching of a repository away, every kind of it, by GitHub's number for it alone: a name kept here
   * may be one it no longer goes by, and another repository may go by it now. Says how many kinds there were.
   */
  async unwatchRepo(tenant: string, chat: string, repoId: number, expected?: string[]): Promise<number> {
    const gone = this.ctx.storage.transactionSync(() => this.#rowsChange(tenant, chat, repoId, () => this.ctx.storage.sql.exec("DELETE FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND (?4 IS NULL OR watch_id IN (SELECT value FROM json_each(?4))) RETURNING kind", tenant, chat, repoId, expected ? JSON.stringify(expected) : null).toArray().length));
    // (What the operator's cards say may have changed with it: seen to at once.)
    await this.#seeTo(Date.now());
    return gone;
  }

  async ciTicket(id:string,spec?:CiTicket) {
    const sql=this.ctx.storage.sql,now=Date.now();
    if(spec)sql.exec("INSERT INTO ci_tickets VALUES(?,?,?,NULL)",id,JSON.stringify(spec),now+86_400_000);
    const row=sql.exec<{spec:string;confirmed:number|null}>("SELECT spec,confirmed FROM ci_tickets WHERE id=? AND expires>?",id,now).toArray()[0];
    return row?{spec:JSON.parse(row.spec) as CiTicket,confirmed:row.confirmed!==null}:null;
  }
  async ciVisit(id:string, ticket:string,browser:string,verifier:string) {
    if(!await this.ciTicket(ticket))return false;
    const now=Date.now();
    this.ctx.storage.sql.exec("DELETE FROM ci_visits WHERE expires<=?",now);
    this.ctx.storage.sql.exec("DELETE FROM ci_tickets WHERE expires<=?",now);
    this.ctx.storage.sql.exec("INSERT INTO ci_visits VALUES(?,?,?,?,NULL,'open',?)",id,ticket,browser,verifier,now+600_000);
    return true;
  }
  async ciVisitExchange(id:string,browser:string) {
    return this.ctx.storage.sql.exec<{ticket:string;verifier:string}>("UPDATE ci_visits SET stage='exchange' WHERE id=? AND browser=? AND stage='open' AND expires>? RETURNING ticket,verifier",id,browser,Date.now()).toArray()[0] ?? null;
  }
  async ciVisitHold(id:string,browser:string,sealed:string,confirm:string) {
    const now=Date.now(),sql=this.ctx.storage.sql;
    const result=this.ctx.storage.transactionSync(()=>{
      const row=sql.exec<{expires:number}>("UPDATE ci_visits SET stage='confirm',confirm=? WHERE id=? AND browser=? AND stage='exchange' AND expires>? RETURNING expires",confirm,id,browser,now).toArray()[0];
      sql.exec("INSERT OR IGNORE INTO chat_link_tokens(visit,token,give_back_at) VALUES(?,?,?)",id,sealed,row?.expires ?? now);
      return row?.expires;
    });
    await this.#seeTo(result ?? now);
    return result!==undefined;
  }
  async ciVisitProof(id:string,browser:string,confirm:string) {
    return this.ctx.storage.sql.exec<{ticket:string;token:string}>("SELECT v.ticket,t.token FROM ci_visits v JOIN chat_link_tokens t ON t.visit=v.id WHERE id=? AND browser=? AND confirm=? AND stage='confirm' AND expires>? AND give_back_at>?",id,browser,confirm,Date.now(),Date.now()).toArray()[0] ?? null;
  }
  async confirmCiHandover(id:string,browser:string,confirm:string, setup?: { installation:string; results:Partial<Record<GuidedFeature,Readiness>> }) {
    const sql=this.ctx.storage.sql,now=Date.now();
    const admitted=this.ctx.storage.transactionSync(()=>{
      const row=sql.exec<{ticket:string;spec:string}>(`SELECT v.ticket,t.spec FROM ci_visits v JOIN ci_tickets t ON t.id=v.ticket
        JOIN chat_link_tokens e ON e.visit=v.id WHERE v.id=? AND v.browser=? AND v.confirm=? AND v.stage='confirm'
        AND v.expires>? AND t.expires>? AND t.confirmed IS NULL AND e.give_back_at>?`,id,browser,confirm,now,now,now).toArray()[0];
      if(!row)return false;
      const t=JSON.parse(row.spec) as CiTicket;
      const d={...t.dest,ticket:row.ticket};
      const place=JSON.stringify([d.scope,d.app,d.thread ?? ""]);
      sql.exec("INSERT INTO ci_destinations VALUES(?,?,?,?,?,?,?) ON CONFLICT(tenant,repo_id,number,place,requester) DO UPDATE SET dest=excluded.dest",
        t.tenant,t.repoId,t.number,place,d.person,JSON.stringify(d),now);
      if (setup && guidanceEnabled(this.env)) {
        const target = { tenant: t.tenant, id: t.repoId, repo: t.repo, installation: setup.installation };
        this.#setup.rememberCi(target, t.number, place, d.person, d, setup.results);
      }
      sql.exec("UPDATE ci_tickets SET confirmed=?,expires=? WHERE id=?",now,now+30*86_400_000,row.ticket);
      sql.exec("DELETE FROM ci_visits WHERE id=?",id);
      sql.exec("UPDATE chat_link_tokens SET give_back_at=? WHERE visit=?",now,id);
      return true;
    });
    if(admitted)await this.#seeTo(now);
    return admitted;
  }
  async finishCiVisit(id:string) {
    const sql=this.ctx.storage.sql,now=Date.now();
    this.ctx.storage.transactionSync(()=>{
      sql.exec("DELETE FROM ci_visits WHERE id=?",id);
      sql.exec("UPDATE chat_link_tokens SET give_back_at=? WHERE visit=?",now,id);
    });
    await this.#seeTo(now);
  }
  async ciCardQuestion(tenant:string,app:string,receipt:string) {
    return this.ctx.storage.sql.exec<{org:string;scope:string;person:string;brain:string;proposal:string}>("SELECT org,scope,person,brain,proposal FROM ci_card_questions WHERE tenant=? AND app=? AND receipt=?",tenant,app,receipt).toArray()[0] ?? null;
  }

  async bindCiCard(tenant:string,d:CiDestination,receipt:string,brain:string,proposal:string) {
    // A reply to an old copy of an edited card cannot veto a different proposal by mistake.
    this.ctx.storage.sql.exec("INSERT INTO ci_card_questions VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(tenant,app,receipt) DO UPDATE SET proposal=CASE WHEN proposal=excluded.proposal THEN proposal ELSE '' END",tenant,d.app,receipt,d.org,d.scope,d.person,brain,proposal);
  }

  /** A repository-wide subscription is notify-only. A handover names its original PR, person and destination. */
  async setCiDestination(tenant: string, id: number, number: number, d: CiDestination, remove: boolean, setup?: {repo:string;installation:string;results:Partial<Record<GuidedFeature, Readiness>>}) {
    const place = JSON.stringify([d.scope,d.app,d.thread ?? ""]);
    const person = number ? d.person : "";
    const sql = this.ctx.storage.sql;
    if (remove) this.ctx.storage.transactionSync(()=>{
      sql.exec("DELETE FROM ci_destinations WHERE tenant=? AND repo_id=? AND number=? AND place=? AND requester=?",tenant,id,number,place,person);
      if(number)sql.exec(`DELETE FROM ci_tickets WHERE json_extract(spec,'$.tenant')=? AND json_extract(spec,'$.repoId')=? AND json_extract(spec,'$.number')=?
        AND json_extract(spec,'$.dest.scope')=? AND json_extract(spec,'$.dest.app')=? AND coalesce(json_extract(spec,'$.dest.thread'),'')=? AND json_extract(spec,'$.dest.person')=?`,
        tenant,id,number,d.scope,d.app,d.thread??"",person);
    });
    else this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT OR IGNORE INTO ci_destinations VALUES(?,?,?,?,?,?,?)",tenant,id,number,place,person,JSON.stringify(d),Date.now());
      if (setup && guidanceEnabled(this.env)) this.#setup.rememberCi({tenant,id,repo:setup.repo,installation:setup.installation},number,place,person,d,setup.results);
    });
  }

  async ciDestinations(tenant: string, id: number, number: number) {
    return this.ctx.storage.sql.exec<{number:number;dest:string;since:number}>("SELECT number,dest,since FROM ci_destinations WHERE tenant=? AND repo_id=? AND number IN (0,?)",tenant,id,number).toArray()
      .map(r => ({ number:r.number, since:r.since, dest:JSON.parse(r.dest) as CiDestination }));
  }

  /** Everything a chat watches, ended or not, each kind by itself. */
  async repoWatches(tenant: string, chat: string): Promise<RepoWatch[]> {
    const guided = guidanceEnabled(this.env);
    const sql = guided ? this.#setup.sql : this.ctx.storage.sql;
    const status = guided ? ", (SELECT json_extract(result,'$.state') FROM capability_watch_gaps g WHERE g.watch_id=w.watch_id) AS setup" : "";
    return sql
      .exec<RepoWatch>(`SELECT connector, app_id, tenant_key, repo_id, repo, kind, enabled_at, by_ AS by, status, ended_reason, ended_at, watch_id, until, gap, who, card${status} FROM chat_repo_watches w WHERE tenant = ? AND chat = ? ORDER BY repo, kind`, tenant, chat)
      .toArray()
      .map((each) => ({ ...each }));
  }

  /**
   * Ends a chat's watching of a repository by itself (it may no longer be said there), with why: not taken away.
   * `seen`: the watches (by watch_id) the caller found it could no longer see, read before it looked: only those end
   * (RFC #231 §10.1 e). One stopped and set again meanwhile is another watch, made after that look, and stays.
   */
  async endRepoWatch(tenant: string, chat: string, repoId: number, reason: string, seen: string[]): Promise<void> {
    if (seen.length === 0) return;
    const ids = JSON.stringify(seen);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("UPDATE chat_repo_watches SET status = 'ended', ended_reason = ?, ended_at = ? WHERE tenant = ? AND chat = ? AND repo_id = ? AND status = 'active' AND watch_id IN (SELECT value FROM json_each(?))", reason.slice(0, 200), Date.now(), tenant, chat, repoId, ids);
      // (A kind of it still waiting ends too: and is said of as one that could not be set, as it may be said then.)
      this.#endWaiting("tenant = ? AND chat = ? AND repo_id = ? AND watch_id IN (SELECT value FROM json_each(?))", [tenant, chat, repoId, ids], "notset", { why: "unseen" });
    });
    await this.#seeTo(Date.now());
  }

  /** Every watch a chat has now, active or waiting, by its id: what a look at the whole chat is made against (see endChatWatches). */
  async chatWatchIds(tenant: string, chat: string): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ watch_id: string }>("SELECT watch_id FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND status IN ('active', 'waiting')", tenant, chat).toArray().map((each) => each.watch_id);
  }

  /**
   * Ends every watch a chat has, at once, with why (it may no longer be told anything of any repository): as the
   * watches were when the caller looked (`seen`, their ids read before it asked; RFC #231 §10.1 e). Where any watch the
   * chat has now was made since (or a kind set again), what was found is of another chat than this one is now: nothing
   * is ended, and "changed" says to look again. Pending notices of the chat go with them, under the same check.
   */
  async endChatWatches(tenant: string, chat: string, reason: string, seen: string[]): Promise<"ended" | "changed"> {
    const sql = this.ctx.storage.sql;
    const ids = JSON.stringify(seen);
    const done = this.ctx.storage.transactionSync(() => {
      const now = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND status IN ('active', 'waiting') AND watch_id NOT IN (SELECT value FROM json_each(?))", tenant, chat, ids).one().n;
      if (now > 0) return "changed" as const;
      // (Waiting ones too, in the same step, and nothing more said of any of them here: see stateNoticeOf.)
      this.#rowsChange(tenant, chat, undefined, () => {
        sql.exec("UPDATE chat_repo_watches SET status = 'ended', ended_reason = ?, ended_at = ?, installation = NULL, gap = NULL, who = NULL, told = NULL, card = NULL, until = NULL WHERE tenant = ? AND chat = ? AND status IN ('active', 'waiting') AND watch_id IN (SELECT value FROM json_each(?))", reason.slice(0, 200), Date.now(), tenant, chat, ids);
        sql.exec("DELETE FROM watch_notices WHERE tenant = ? AND chat = ?", tenant, chat);
      });
      return "ended" as const;
    });
    if (done === "ended") await this.#seeTo(Date.now());
    return done;
  }

  /** The name a watched repository goes by now, as GitHub said it on reading it by its number. */
  async renameWatchedRepo(tenant: string, repoId: number, name: string): Promise<void> {
    if (/^[\w.-]+\/[\w.-]+$/.test(name)) this.ctx.storage.sql.exec("UPDATE chat_repo_watches SET repo = ? WHERE tenant = ? AND repo_id = ? AND repo != ?", name.toLowerCase(), tenant, repoId, name.toLowerCase());
  }

  /** Routing hints only. The destination owns the subscription and its disclosure receipt. */
  async registerSetterRoute(tenant: string, chat: string, version: string, repoId: number, installation: string, kinds: WatchKind[], since: number): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO setter_routes VALUES (?, ?, ?, ?, ?, ?, ?)", tenant, chat, version, repoId, installation, JSON.stringify(kinds), since);
  }

  async removeSetterRoute(tenant: string, chat: string, version: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM setter_routes WHERE tenant = ? AND chat = ? AND version = ?", tenant, chat, version);
  }

  /** A repository webhook may arrive first. Only authenticated App ingress additionally opens routing to personal subscriptions. */
  #intake(key: string, tenant: string, repoId: number, whole: Record<string, unknown>, now: number, what: string): void {
    this.ctx.storage.sql.exec(`INSERT INTO watch_intake (key,tenant,repo_id,opened,received_at,what) VALUES (?,?,?,?,?,?)
      ON CONFLICT(key) DO UPDATE SET opened = json_set(watch_intake.opened, '$.installation', json_extract(excluded.opened,'$.installation')), done = 0, cursor = ''
      WHERE json_type(watch_intake.opened,'$.installation') IS NULL AND json_type(excluded.opened,'$.installation') = 'text'
        AND EXISTS (SELECT 1 FROM setter_routes WHERE tenant = excluded.tenant AND repo_id = excluded.repo_id AND since <= watch_intake.received_at)`, key,tenant,repoId,JSON.stringify(whole),now,what);
  }

  /**
   * Takes in what GitHub said was opened, once: kept before anything is answered, and handed on to the chats that
   * watch it afterwards (see #handOn). The same thing said again, by either hook, is the same row.
   */
  async takeOpened(tenant: string, opened: { repo_id: number; kind: WatchKind; object_id: number; opened_at: number }, whole: Record<string, unknown>): Promise<void> {
    const key = `${tenant}:${opened.repo_id}:${opened.kind}:${opened.object_id}`;
    const now = Date.now();
    // (Only what was opened within the last day: anything older, delivered again or late, is not said anywhere.)
    if (now - opened.opened_at > WATCH_DEADLINE_MS) return;
    this.#intake(key, tenant, opened.repo_id, whole, now, "opened");
    await this.#seeTo(now);
  }

  /**
   * Takes in an update GitHub said of something in a repository (RFC #231), once by its event key, however often and by
   * whichever hook it comes: kept before anything is answered, and handed on to the chats told of that kind of update.
   */
  async takeUpdate(tenant: string, update: { repo_id: number; watch: WatchKind; event_key: string; at: number }, whole: Record<string, unknown>): Promise<void> {
    const now = Date.now();
    if (!WATCH_KINDS.includes(update.watch) || !update.watch.includes(".") || now > dueBy(update.at, await this.watchHours(tenant))) return;
    this.#intake(`${tenant}:${update.repo_id}:u:${update.event_key}`, tenant, update.repo_id, whole, now, "update");
    await this.#seeTo(now);
  }

  /**
   * Whether an update of something, at a moment, is still one the chat is told of: its kind of update watched and
   * active, and the update no earlier than that watch began (to the second, as GitHub counts). Turned off and on again
   * is a new watch, from then.
   */
  async updateStands(tenant: string, chat: string, repoId: number, watch: WatchKind, at: number): Promise<boolean> {
    const row = this.ctx.storage.sql.exec<{ enabled_at: number }>("SELECT enabled_at FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? AND kind = ? AND status = 'active'", tenant, chat, repoId, watch).toArray()[0];
    return row !== undefined && Math.floor(at / 1000) >= Math.floor(row.enabled_at / 1000);
  }

  /** Whether someone in the chat chose which kinds of update a repository's watch has (see watch_updates_chosen). */
  async updatesChosen(tenant: string, chat: string, repoId: number): Promise<boolean> {
    return this.ctx.storage.sql.exec("SELECT 1 FROM watch_updates_chosen WHERE tenant = ? AND chat = ? AND repo_id = ?", tenant, chat, repoId).toArray().length > 0;
  }

  /** Marks a chat's watches to be given their kinds of update (as one set before there were any was), and sees to it soon. */
  async giveUpdatesTo(tenant: string, chat: string): Promise<void> {
    this.ctx.storage.sql.exec("INSERT INTO watch_update_checks (tenant, chat, next_at) VALUES (?, ?, 0) ON CONFLICT (tenant, chat) DO UPDATE SET next_at = 0, tries = 0", tenant, chat);
    await this.#seeTo(Date.now());
  }

  /**
   * Gives the chats marked so their kinds of update, a few at a time, by the same rule as a watch set now (see
   * giveUpdates in github-watch.ts): each kind active where its events reach here, waiting (and said) where not. Not
   * found out just now: tried again later, a few times.
   */
  async #updateChecks(now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const due = sql.exec<{ tenant: string; chat: string; tries: number }>("SELECT tenant, chat, tries FROM watch_update_checks WHERE next_at <= ? ORDER BY next_at LIMIT 5", now).toArray();
    if (due.length === 0) return;
    const { giveUpdates } = await import("./connectors/github-watch");
    for (const each of due) {
      const done = await giveUpdates(this.env, each.tenant, each.chat).catch(() => false);
      if (done || each.tries + 1 >= 6) sql.exec("DELETE FROM watch_update_checks WHERE tenant = ? AND chat = ?", each.tenant, each.chat);
      else sql.exec("UPDATE watch_update_checks SET tries = tries + 1, next_at = ? WHERE tenant = ? AND chat = ?", now + 60_000 * 2 ** each.tries, each.tenant, each.chat);
    }
  }

  /** A tenant's working hours for updates (RFC #231 §8): as set, or the default. */
  async watchHours(tenant: string): Promise<WorkHours> {
    const kept = this.ctx.storage.sql.exec<{ hours: string }>("SELECT hours FROM tenant_watch_hours WHERE tenant = ?", tenant).toArray()[0]?.hours;
    const hours = kept ? (JSON.parse(kept) as unknown) : undefined;
    return validHours(hours) ? hours : DEFAULT_WORK_HOURS;
  }

  /** Sets a tenant's working hours for updates: an IANA zone, days of the week (1 Monday … 7 Sunday), whole hours. */
  async setWatchHours(tenant: string, hours: unknown): Promise<{ ok: true; hours: WorkHours } | { error: string }> {
    this.#requireTenant(tenant);
    if (!validHours(hours)) return { error: "hours are { zone: an IANA time zone, days: [1..7], from: 0-23, to: 1-24 } with from before to" };
    this.ctx.storage.sql.exec("INSERT INTO tenant_watch_hours (tenant, hours) VALUES (?, ?) ON CONFLICT (tenant) DO UPDATE SET hours = excluded.hours", tenant, JSON.stringify({ zone: hours.zone, days: [...new Set(hours.days)].sort(), from: hours.from, to: hours.to }));
    return { ok: true, hours: await this.watchHours(tenant) };
  }

  /**
   * Something an update was told from was taken back on GitHub (a comment deleted, a review dismissed): told to every
   * chat that watches the repository, for what is still to be said of it to be said without it.
   */
  async watchMaterialGone(tenant: string, repoId: number, ref: string): Promise<void> {
    for (const each of this.ctx.storage.sql.exec<{ chat: string }>("SELECT DISTINCT chat FROM chat_repo_watches WHERE tenant = ? AND repo_id = ? AND status = 'active'", tenant, repoId).toArray()) {
      await this.env.BRAIN.getByName(`${tenant}:chat:${each.chat}`).watchMaterialGone(ref).catch(() => undefined);
    }
  }

  /**
   * Hands what was taken in on to the chats that watch its repository: a page of them at a time, by their ids from
   * where the last page ended (never by a count, which a chat that stops watching meanwhile would shift). Each chat's
   * handing is kept by itself before the page is passed, and tried until its Brain has it, without holding up the
   * others. At most a few pages each time: whether there is more to do at once is said.
   */
  async #handOn(now: number): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM watch_intake WHERE done = 1 AND received_at < ?", now - WATCH_KEPT_MS);
    sql.exec("DELETE FROM watch_handoffs WHERE key NOT IN (SELECT key FROM watch_intake)");
    sql.exec("DELETE FROM watch_routes WHERE key NOT IN (SELECT key FROM watch_intake)");
    let pages = 0;
    // (An update is for the chats that watch its kind of update, "issue.comment" and so on.)
    for (const intake of sql.exec<{ key: string; tenant: string; repo_id: number; kind: string; cursor: string; mention: number; at: number; repo: string; installation: string | null; received_at: number }>("SELECT received_at, json_extract(opened, '$.installation') AS installation, key, tenant, repo_id, CASE what WHEN 'update' THEN json_extract(opened, '$.watch') ELSE json_extract(opened, '$.kind') END AS kind, cursor, json_type(opened, '$.mention') IS NOT NULL AS mention, COALESCE(json_extract(opened, '$.opened_at'), json_extract(opened, '$.at')) AS at, json_extract(opened, '$.repo') AS repo FROM watch_intake WHERE done = 0 ORDER BY received_at LIMIT 20").toArray()) {
      // (No more pages this time; what was handed already is still tried below.)
      if (pages >= WATCH_PAGES_AT_ONCE) break;
      pages++;
      // (Only the chats that watch this kind: no other is woken for it.)
      const page = sql.exec<{ chat: string }>(`SELECT chat FROM chat_repo_watches WHERE tenant = ?1 AND repo_id = ?2 AND kind = ?3 AND status = 'active' AND chat > ?4
        UNION SELECT chat FROM chat_repo_links WHERE ?6 AND tenant = ?1 AND repo_id = ?2 AND repo = ?7 AND chat > ?4 AND linked_at <= ?8 AND installation IS NOT NULL AND app_id IS NOT NULL AND tenant_key IS NOT NULL AND repo_id_source = 'verified'
        UNION SELECT chat FROM setter_routes WHERE tenant = ?1 AND repo_id = ?2 AND installation = ?9 AND chat > ?4 AND since <= MIN(?8, ?10) AND ?3 IN (SELECT value FROM json_each(kinds))
        ORDER BY chat LIMIT ?5`, intake.tenant, intake.repo_id, intake.kind, intake.cursor, WATCH_PAGE, intake.mention, intake.repo, intake.at, intake.installation, intake.received_at).toArray();
      this.ctx.storage.transactionSync(() => {
        for (const { chat } of page) {
          const candidates = intake.installation ? sql.exec<{ version: string }>("SELECT version FROM setter_routes WHERE tenant = ? AND repo_id = ? AND chat = ? AND installation = ? AND since <= ? AND ? IN (SELECT value FROM json_each(kinds)) ORDER BY since,version", intake.tenant, intake.repo_id, chat, intake.installation, Math.min(intake.at, intake.received_at), intake.kind).toArray() : [];
          const personallyRouted = candidates.length > 0 && !sql.exec(`SELECT 1 FROM chat_repo_watches WHERE tenant = ?1 AND chat = ?2 AND repo_id = ?3 AND kind = ?4 AND status = 'active' AND enabled_at <= ?5
            UNION ALL SELECT 1 FROM chat_repo_links WHERE ?6 AND tenant = ?1 AND chat = ?2 AND repo_id = ?3 AND repo = ?7 AND linked_at <= ?5 AND installation IS NOT NULL AND app_id IS NOT NULL AND tenant_key IS NOT NULL AND repo_id_source = 'verified' LIMIT 1`, intake.tenant, chat, intake.repo_id, intake.kind, intake.at, intake.mention, intake.repo).toArray().length;
          // Freeze candidate versions once. A retry or a second copy from another webhook cannot select a new authority.
          const first = sql.exec("INSERT OR IGNORE INTO watch_routes (key,chat,versions) VALUES (?,?,?) RETURNING key", intake.key, chat, personallyRouted ? JSON.stringify(candidates.map((row) => row.version)) : null).toArray();
          if (first.length) sql.exec("INSERT OR IGNORE INTO watch_handoffs (key, chat, next_at) VALUES (?, ?, ?)", intake.key, chat, now);
        }
        if (page.length < WATCH_PAGE) sql.exec("UPDATE watch_intake SET done = 1, cursor = ? WHERE key = ?", page.at(-1)?.chat ?? intake.cursor, intake.key);
        else sql.exec("UPDATE watch_intake SET cursor = ? WHERE key = ?", page.at(-1)!.chat, intake.key);
      });
    }
    for (const due of sql.exec<{ key: string; chat: string; tries: number; tenant: string; opened: string; received_at: number; what: string; versions: string | null }>("SELECT h.key, h.chat, h.tries, r.versions, i.tenant, i.opened, i.received_at, i.what FROM watch_handoffs h LEFT JOIN watch_routes r ON r.key = h.key AND r.chat = h.chat JOIN watch_intake i ON i.key = h.key WHERE h.next_at <= ? ORDER BY h.next_at LIMIT 100", now).toArray()) {
      const item = JSON.parse(due.opened) as Mentioned & { installation?: string };
      const link = item.mention && sql.exec<{ app_id: string; version: string }>("SELECT app_id, version FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo_id = ? AND repo = ? AND linked_at <= ? AND installation IS NOT NULL AND app_id IS NOT NULL AND tenant_key IS NOT NULL AND repo_id_source = 'verified'", due.tenant, due.chat, item.repo_id, item.repo, "opened_at" in item ? item.opened_at : item.at).toArray()[0];
      const dest = link ? { connector: "feishu", app_id: link.app_id } : sql.exec<{ connector: string; app_id: string }>("SELECT connector, app_id FROM chat_repo_watches WHERE tenant = ? AND chat = ? AND repo_id = ? LIMIT 1", due.tenant, due.chat, item.repo_id).toArray()[0];
      // (With when it was taken in here: everything said of it, by itself or in a summary, is held to a day from then.)
      // (Past its day, nothing of it is said: not handed on.)
      const brain = this.env.BRAIN.getByName(`${due.tenant}:chat:${due.chat}`);
      const to = dest ? { connector: dest.connector, app_id: dest.app_id, chat: due.chat } : undefined;
      // (Past its time, nothing of it is said: not handed on. An update's time is its working day, as at every step: see dueBy.)
      const deadline = due.what === "update" ? dueBy(due.received_at, await this.watchHours(due.tenant)) : due.received_at + WATCH_DEADLINE_MS;
      const pastDue = now > deadline;
      let handed = true;
      if (!pastDue && due.versions && item.installation) {
        const event = setterEvent(item, item.installation, due.received_at, deadline);
        handed = await brain.watchFromSetters(event, JSON.parse(due.versions)).catch(() => false);
      } else if (!pastDue && !due.versions && to) {
        const event = { ...item, received_at: due.received_at };
        const send = link ? brain.watchMention(to, event, link.version) : "event_key" in event ? brain.watchUpdate(to, event) : brain.watchOpened(to, event);
        handed = await send.then(() => true, () => false);
      }
      if (handed || (!due.versions && due.tries + 1 >= WATCH_HANDOFF_TRIES)) sql.exec("DELETE FROM watch_handoffs WHERE key = ? AND chat = ?", due.key, due.chat);
      else sql.exec("UPDATE watch_handoffs SET tries = tries + 1, next_at = ? WHERE key = ? AND chat = ?", now + 30_000 * 2 ** Math.min(due.tries, 5), due.key, due.chat);
    }
    return sql.exec("SELECT 1 FROM watch_intake WHERE done = 0 LIMIT 1").toArray().length > 0 && pages >= WATCH_PAGES_AT_ONCE;
  }

  /**
   * Gives a link made before repositories were known by GitHub's number the number worked out for it (RFC #201 §2b):
   * only where the link is still the very one that was read (same version, same installation, still without one),
   * and the installation it was worked out through is still this tenant's; in one step with the record of it. Says
   * "filled", "same" (the same number was given it already), or "stopped" (anything else: nothing is done).
   */
  async fillRepoId(tenant: string, chat: string, read: { repo: string; version: string; installation: string | null }, repoId: number, evidence: string, through: string): Promise<"filled" | "same" | "stopped"> {
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      if (sql.exec<{ tenant: string }>("SELECT tenant FROM github_installations WHERE installation_id = ?", through).toArray()[0]?.tenant !== tenant) return "stopped" as const;
      const written = sql.exec("UPDATE chat_repo_links SET repo_id = ?, repo_id_source = 'inferred' WHERE tenant = ? AND chat = ? AND repo = ? AND version = ? AND installation IS ? AND repo_id IS NULL RETURNING repo", repoId, tenant, chat, read.repo, read.version, read.installation).toArray().length;
      if (written > 0) {
        sql.exec("INSERT INTO repo_id_fills (tenant, chat, repo, version, repo_id, evidence, at) VALUES (?, ?, ?, ?, ?, ?, ?)", tenant, chat, read.repo, read.version, repoId, evidence, Date.now());
        return "filled" as const;
      }
      const now = sql.exec<{ version: string; repo_id: number | null }>("SELECT version, repo_id FROM chat_repo_links WHERE tenant = ? AND chat = ? AND repo = ?", tenant, chat, read.repo).toArray()[0];
      return now && now.version === read.version && now.repo_id === repoId ? ("same" as const) : ("stopped" as const);
    });
  }

  /** A tenant's name, as its operator gave it. */

  /** A tenant's name, as its operator gave it. */
  async tenantName(tenant: string): Promise<string | null> {
    return this.ctx.storage.sql.exec<{ name: string }>("SELECT name FROM tenants WHERE id = ?", tenant).toArray()[0]?.name ?? null;
  }

  /** The chat apps a tenant is reached through, by id. */
  async feishuAppsOf(tenant: string): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ app_id: string }>("SELECT app_id FROM feishu_apps WHERE tenant = ? ORDER BY app_id", tenant).toArray().map((each) => each.app_id);
  }

  /**
   * Notes that a GitHub account (by GitHub's number for it) authorised as one person of a tenant,
   * whose grant is kept under `grant`. False, and nothing noted, where the account is someone
   * else's there already by an authorisation of theirs, or where this person holds another
   * account: that one has to be given up first. "same": it was theirs already. One step, so two
   * cannot both come to hold one. The operator's own table of who a GitHub account is (which
   * names the user a comment on GitHub is taken to come from) is neither read nor written here:
   * its names are not the chat's names for people, so the two cannot be told apart or alike.
   */
  /**
   * `binding`: a name for this binding, should it be made now. What comes back says which binding
   * the note is of: the one made now, or the one that was there (kept: the account never stopped
   * being theirs). Whatever is done later on the strength of a binding names it, so that a note
   * made anew of the same account and person is not taken for the earlier one.
   */
  /**
   * `generation`: the grant's own count of how often the person has given their authorisation
   * up. A note found there from the same count is this same binding (asked for again, or the
   * account was never given up). One from an earlier count is of a binding that has been given
   * up and whose clearing away has not arrived yet: it becomes the note of this new one, under the
   * new name, so that the clearing away, when it comes, finds nothing of its own to take.
   */
  async claimGithubPerson(tenant: string, account: string, grant: string, binding = "", generation = 0): Promise<{ how: "new" | "same"; binding: string } | false> {
    const sql = this.ctx.storage.sql;
    const held = sql.exec<{ grant_name: string; binding: string | null; generation: number | null }>("SELECT grant_name, binding, generation FROM github_people WHERE tenant = ? AND account = ?", tenant, account).toArray()[0];
    if (held) {
      if (held.grant_name !== grant) return false;
      // (One noted before bindings had names, or under an earlier count, gets this one's.)
      if (held.binding === null || (held.generation ?? 0) < generation) {
        sql.exec("UPDATE github_people SET binding = ?, generation = ?, console_ref = lower(hex(randomblob(16))) WHERE tenant = ? AND account = ?", binding, generation, tenant, account);
        return { how: held.binding === null ? "same" : "new", binding };
      }
      return { how: "same", binding: held.binding };
    }
    if (sql.exec("SELECT 1 FROM github_people WHERE grant_name = ?", grant).toArray().length > 0) return false;
    sql.exec("INSERT INTO github_people (tenant, account, grant_name, binding, generation, console_ref) VALUES (?, ?, ?, ?, ?, lower(hex(randomblob(16))))", tenant, account, grant, binding, generation);
    return { how: "new", binding };
  }

  /** That account is no longer the person's whose grant this is: that one, and no other they hold since. With no account named: whatever is noted as theirs. */
  /**
   * `binding`: only the note of that binding. `upTo`: only notes made under that count of the
   * grant's, or an earlier one (or before there was a count). One made since, of the same account
   * and person, is another and stays: whoever clears away takes what was theirs to take.
   */
  async releaseGithubPerson(grant: string, account?: string, binding?: string, upTo?: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const old = upTo === undefined ? "" : " AND COALESCE(generation, 0) <= ?";
    const count = upTo === undefined ? [] : [upTo];
    if (account === undefined) sql.exec(`DELETE FROM github_people WHERE grant_name = ?${old}`, grant, ...count);
    else if (binding === undefined) sql.exec(`DELETE FROM github_people WHERE grant_name = ? AND account = ?${old}`, grant, account, ...count);
    else sql.exec(`DELETE FROM github_people WHERE grant_name = ? AND account = ? AND COALESCE(binding, '') = ?${old}`, grant, account, binding, ...count);
  }

  /** The grant under which a GitHub account is some person's in one tenant, by name; none where it is nobody's there. */
  async githubPersonGrant(tenant: string, account: string): Promise<{ grant: string; binding: string } | null> {
    const noted = this.ctx.storage.sql.exec<{ grant_name: string; binding: string | null }>("SELECT grant_name, binding FROM github_people WHERE tenant = ? AND account = ?", tenant, account).toArray()[0];
    return noted ? { grant: noted.grant_name, binding: noted.binding ?? "" } : null;
  }

  /** Apply the tenant and optional owner filter before sorting and paging. */
  async githubAuthorizationBindings(tenant: string, query: { id?: string; owner?: string; offset?: number }) {
    const where = ["tenant = ?"];
    const params = [tenant];
    if (query.id !== undefined) { where.push("console_ref = ?"); params.push(query.id); }
    if (query.owner !== undefined) { where.push("grant_name = ?"); params.push(query.owner); }
    return this.ctx.storage.sql.exec<{ id: string; name: string; account: string; binding: string }>(
      `SELECT console_ref AS id, grant_name AS name, account, COALESCE(binding, '') AS binding FROM github_people
       WHERE ${where.join(" AND ")} ORDER BY console_ref LIMIT 21 OFFSET ?`, ...params, query.offset ?? 0).toArray();
  }

  /** Every grant given as one GitHub account, in whichever tenant. */
  async githubGrantsOf(account: string): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ grant_name: string }>("SELECT grant_name FROM github_people WHERE account = ?", account).toArray().map((each) => each.grant_name);
  }

  async resolveIdentity(tenant: string, provider: string, externalId: string): Promise<string | null> {
    const rows = this.ctx.storage.sql
      .exec<{ user_id: string }>("SELECT user_id FROM identities WHERE tenant = ? AND provider = ? AND external_id = ?", tenant, provider, externalId)
      .toArray();
    return rows[0]?.user_id ?? null;
  }

  /**
   * Records model tokens a tenant used and says whether it may keep spending today. All tenants
   * share one provider key, so this is what stops one tenant from using up everyone's allowance.
   */
  /** What a tenant may use: its own figures where the operator set them, the defaults elsewhere. */
  /** What the branches a tenant's sandbox work pushes to begin with, where it said: none for the default. */
  /**
   * Where a conversation stands on messages (by name): whether it holds anything made from each, as of its numbered
   * settling (`seq`, rising with each settling the conversation makes); an older settling never undoes a newer one. At
   * most so many at a time: says which it wrote down (the rest are to be told again, under a newer number), and which of
   * those it holds were taken back already (see noteRecalled).
   *
   * Kept, so that this holds whatever comes late: for each message a conversation holds, the newest settling that said
   * so; for each conversation, the newest settling that said it no longer holds one (its floor). Nothing older than the
   * floor is written down: that is only ever a settling overtaken by a newer one, which its sender tells again.
   */
  async syncHolders(scope: string, entries: { subject: string; present: boolean; seq: number }[]): Promise<{ recorded: string[]; recalled: string[] }> {
    const now = Date.now();
    const taken = entries.slice(0, HOLDERS_AT_ONCE);
    const sql = this.ctx.storage.sql;
    return this.ctx.storage.transactionSync(() => {
      const floor = sql.exec<{ seq: number }>("SELECT seq FROM message_holders_floor WHERE scope = ?", scope).toArray()[0]?.seq ?? Number.NEGATIVE_INFINITY;
      const recorded = taken.filter((each) => each.seq >= floor);
      for (const each of recorded) {
        if (each.present) {
          sql.exec("INSERT INTO message_holders (subject, scope, present, seq, at) VALUES (?, ?, 1, ?, ?) ON CONFLICT (subject, scope) DO UPDATE SET present = 1, seq = excluded.seq, at = excluded.at WHERE excluded.seq > message_holders.seq", each.subject, scope, each.seq, now);
          continue;
        }
        // No longer held: the row goes (unless a newer settling said it is held), and the floor rises to this one.
        sql.exec("DELETE FROM message_holders WHERE subject = ? AND scope = ? AND seq < ?", each.subject, scope, each.seq);
        sql.exec("INSERT INTO message_holders_floor (scope, seq) VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET seq = MAX(message_holders_floor.seq, excluded.seq)", scope, each.seq);
      }
      const recalled = recorded.filter((each) => each.present && sql.exec("SELECT 1 FROM message_recalled WHERE subject = ?", each.subject).toArray().length > 0).map((each) => each.subject);
      return { recorded: recorded.map((each) => each.subject), recalled };
    });
  }

  /** A message was taken back where it was written (by name): kept, for whoever is told later that they hold something made from it. */
  async noteRecalled(subject: string): Promise<void> {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO message_recalled (subject, at) VALUES (?, ?)", subject, Date.now());
  }

  /** Of these messages (by name), those taken back where they were written, as kept here: the one look a write in someone's name asks (RFC #257 §24.4). */
  async recalledOf(subjects: string[]): Promise<string[]> {
    const names = [...new Set(subjects)].slice(0, 100);
    if (names.length === 0) return [];
    return this.ctx.storage.sql.exec<{ subject: string }>(`SELECT subject FROM message_recalled WHERE subject IN (${names.map(() => "?").join(",")})`, ...names).toArray().map((row) => row.subject);
  }

  /** The conversations that hold something made from a message, by its name. */
  async holdersOf(subject: string): Promise<string[]> {
    return this.ctx.storage.sql.exec<{ scope: string }>("SELECT scope FROM message_holders WHERE subject = ? AND present = 1", subject).toArray().map((each) => each.scope);
  }

  async branchPrefix(tenant: string): Promise<string | undefined> {
    return (this.ctx.storage.sql.exec("SELECT prefix FROM tenant_branch_prefix WHERE tenant = ?", tenant).toArray()[0] as { prefix?: string } | undefined)?.prefix;
  }

  /** Sets it (null: back to the default). One or more path segments of letters, digits, "-", "_" or ".", ending in "/". */
  async setBranchPrefix(tenant: string, prefix: string | null): Promise<{ prefix: string | null } | { error: string }> {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM tenants WHERE id = ?", tenant).toArray().length === 0) return { error: "no such tenant" };
    if (prefix === null) {
      this.ctx.storage.sql.exec("DELETE FROM tenant_branch_prefix WHERE tenant = ?", tenant);
      return { prefix: null };
    }
    if (!/^(?:[A-Za-z0-9][\w.-]{0,39}\/){1,3}$/.test(prefix) || prefix.includes("..")) return { error: "a prefix is one to three path segments, each ending in \"/\" (agent/, say)" };
    this.ctx.storage.sql.exec("INSERT INTO tenant_branch_prefix (tenant, prefix) VALUES (?, ?) ON CONFLICT(tenant) DO UPDATE SET prefix = excluded.prefix", tenant, prefix);
    return { prefix };
  }

  async limits(tenant: string): Promise<{ limits: Limits; overrides: Partial<Limits> } | null> {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM tenants WHERE id = ?", tenant).toArray().length === 0) return null;
    return { limits: this.#limits(tenant), overrides: overridesFrom(this.#kept(tenant)) };
  }

  /** Sets some of a tenant's limits (null: back to the default) and says what holds then. See `changed`. */
  async setLimits(tenant: string, change: unknown): Promise<{ limits: Limits; overrides: Partial<Limits> } | { error: string; missing?: true }> {
    const sql = this.ctx.storage.sql;
    if (sql.exec("SELECT 1 FROM tenants WHERE id = ?", tenant).toArray().length === 0) return { error: "no such tenant", missing: true };
    // Read apart from the check below: failing to read what is kept is something going wrong here, not a mistake in what was asked.
    const kept = this.#kept(tenant);
    let next: Partial<Limits>;
    try {
      next = changed(kept, change);
    } catch (err) {
      // What was asked for is not a change that can be made: said as that, apart from anything going wrong here.
      return { error: err instanceof Error ? err.message : String(err) };
    }
    if (Object.keys(next).length === 0) sql.exec("DELETE FROM tenant_limits WHERE tenant = ?", tenant);
    else sql.exec("INSERT INTO tenant_limits (tenant, limits, updated_at) VALUES (?, ?, ?) ON CONFLICT(tenant) DO UPDATE SET limits = excluded.limits, updated_at = excluded.updated_at", tenant, JSON.stringify(next), Date.now());
    const before = limitsFrom(kept), limits = this.#limits(tenant);
    if (this.#raised(before, limits)) await this.#wakeBudgetWaiters(tenant);
    return { limits, overrides: next };
  }

  #raised(previous: Limits, current: Limits): boolean {
    return current.scope_daily_tokens > previous.scope_daily_tokens || current.tenant_daily_tokens > previous.tenant_daily_tokens ||
      current.scope_control_daily_tokens > previous.scope_control_daily_tokens;
  }

  /** Register only parked scopes. Comparing the observed limits also covers a raise racing registration. */
  async budgetWait(tenant: string, scope: string, observed: Limits): Promise<boolean> {
    if (!scope.startsWith(tenant + ":")) return false;
    if (this.#raised(observed, this.#limits(tenant))) return true;
    const day = new Date().toISOString().slice(0, 10);
    this.ctx.storage.sql.exec("DELETE FROM budget_waiters WHERE tenant=? AND day<?", tenant, day);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO budget_waiters(tenant,scope,stamp,day) VALUES (?,?,?,?)", tenant, scope, crypto.randomUUID(), day);
    return false;
  }

  async #wakeBudgetWaiters(tenant: string): Promise<void> {
    let after = "";
    for (;;) {
      const page = this.ctx.storage.sql.exec<{scope:string;stamp:string}>("SELECT scope,stamp FROM budget_waiters WHERE tenant=? AND scope>? ORDER BY scope LIMIT 16", tenant, after).toArray();
      if (!page.length) return;
      await Promise.allSettled(page.map(async row => {
        await this.env.BRAIN.getByName(row.scope).budgetChanged();
        this.ctx.storage.sql.exec("DELETE FROM budget_waiters WHERE tenant=? AND scope=? AND stamp=?", tenant, row.scope, row.stamp);
      }));
      after = page[page.length-1].scope;
    }
  }

  #kept(tenant: string): unknown {
    const kept = this.ctx.storage.sql.exec<{ limits: string }>("SELECT limits FROM tenant_limits WHERE tenant = ?", tenant).toArray()[0]?.limits;
    try {
      return kept ? JSON.parse(kept) : null;
    } catch {
      return null;
    }
  }

  #limits(tenant: string): Limits {
    return limitsFrom(this.#kept(tenant));
  }

  /**
   * Counts tokens against the tenant's day and says whether it is still within what it may
   * spend; with it, the tenant's limits as they stand, for the scope that asked to go by.
   */
  async recordUsage(tenant: string, tokens: number): Promise<{ allowed: boolean; used: number; budget: number; day: string; limits: Limits }> {
    const day = new Date().toISOString().slice(0, 10);
    const sql = this.ctx.storage.sql;
    const add = Number.isFinite(tokens) && tokens > 0 ? Math.min(Math.floor(tokens), 1_000_000_000) : 0;
    if (add > 0) {
      sql.exec("INSERT INTO tenant_usage (tenant, day, tokens) VALUES (?, ?, ?) ON CONFLICT(tenant, day) DO UPDATE SET tokens = tokens + excluded.tokens", tenant, day, add);
      sql.exec("DELETE FROM tenant_usage WHERE day < ?", new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10));
    }
    const used = sql.exec<{ tokens: number }>("SELECT tokens FROM tenant_usage WHERE tenant = ? AND day = ?", tenant, day).toArray()[0]?.tokens ?? 0;
    // Allowed if the total, including what was just added, is still within the budget.
    const limits = this.#limits(tenant);
    // A reservation is taken if the day, with it, is still within the limit. Asked with nothing to
    // add ("may another call begin?"), a day that is used up says no: also one whose limit is nothing.
    return { allowed: add > 0 ? used <= limits.tenant_daily_tokens : used < limits.tenant_daily_tokens, used, budget: limits.tenant_daily_tokens, day, limits };
  }

  /** Corrects a reservation to what was actually used. May be negative; the total never goes below zero. */
  async adjustUsage(tenant: string, delta: number, day: string): Promise<void> {
    // `day` is the day the reservation was made: a call that spans midnight is settled where it was charged.
    if (!Number.isFinite(delta) || delta === 0 || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
    this.ctx.storage.sql.exec(
      "INSERT INTO tenant_usage (tenant, day, tokens) VALUES (?, ?, MAX(0, ?)) ON CONFLICT(tenant, day) DO UPDATE SET tokens = MAX(0, tokens + ?)",
      tenant,
      day,
      Math.floor(delta),
      Math.floor(delta),
    );
  }

  /** Reserves a sandbox slot for a tenant, so one tenant's burst cannot take every container. */
  /**
   * `lease` names this taking of a place, for a caller that may take a place for the same task more
   * than once (having given one back in between): a giving back that names a lease gives back that
   * taking only, so one that arrives late cannot remove a place taken since.
   */
  async acquireTaskSlot(tenant: string, taskId: string, lifetimeMs?: number, lease?: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    // Each place lapses at a time fixed when it was taken (one from before that was kept: after the fixed time).
    sql.exec("DELETE FROM task_slots WHERE COALESCE(until, taken_at + ?) < ?", SLOT_TTL_MS, now);
    // A taking that was already given back is over: an asking for it that arrives late (calls are not
    // kept in order) neither takes a place nor makes a place taken since its own.
    sql.exec("DELETE FROM leases_returned WHERE at < ?", now - 24 * 60 * 60_000);
    if (lease !== undefined && sql.exec("SELECT 1 FROM leases_returned WHERE lease = ?", lease).toArray().length > 0) return false;
    const held = sql.exec<{ lease: string | null }>("SELECT lease FROM task_slots WHERE task_id = ?", taskId).toArray()[0];
    if (held) {
      // The same taking asked for again, or a place from before takings were named: this taking's. One held under another lease stays that one's.
      if (lease !== undefined && held.lease === null) sql.exec("UPDATE task_slots SET lease = ? WHERE task_id = ?", lease, taskId);
      // Held under another lease: that taking has the place, not this one. (Said as no, so that whoever asked does not take the place for its own.)
      if (lease !== undefined && held.lease !== null && held.lease !== lease) return false;
      return true;
    }
    const limits = this.#limits(tenant);
    const used = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM task_slots WHERE tenant = ?", tenant).one().n;
    if (used >= limits.tenant_sandboxes) return false;
    // Held for longer than this task can live: as long as it may run, and an hour more for it to be taken and to end.
    // How long it may run is what whoever takes the place says it has fixed for the task (the tenant's limit as it stands, if it
    // does not say), so that the place and the task go by one figure whatever is changed in between or later.
    const lifetime = typeof lifetimeMs === "number" && Number.isFinite(lifetimeMs) && lifetimeMs > 0 ? Math.min(lifetimeMs, MOST.task_minutes * 60_000) : limits.task_minutes * 60_000;
    sql.exec("INSERT INTO task_slots (task_id, tenant, taken_at, until, lease) VALUES (?, ?, ?, ?, ?)", taskId, tenant, now, now + Math.max(SLOT_TTL_MS, lifetime + 60 * 60_000), lease ?? null);
    return true;
  }

  async releaseTaskSlot(taskId: string, lease?: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    const over = (which: string) => sql.exec("INSERT OR REPLACE INTO leases_returned (lease, at) VALUES (?, ?)", which, Date.now());
    if (lease === undefined) {
      // Whatever place the task has (it has ended, or was stopped). The taking it was is over too:
      // an asking for that taking that arrives after this takes nothing for a task that is done.
      const held = sql.exec<{ lease: string | null }>("SELECT lease FROM task_slots WHERE task_id = ?", taskId).toArray()[0];
      if (held?.lease) over(held.lease);
      sql.exec("DELETE FROM task_slots WHERE task_id = ?", taskId);
      return;
    }
    // Of one taking only: a place taken since, under another lease, is left.
    sql.exec("DELETE FROM task_slots WHERE task_id = ? AND lease = ?", taskId, lease);
    over(lease);
  }

  #requireTenant(tenant: string) {
    if (this.ctx.storage.sql.exec("SELECT 1 FROM tenants WHERE id = ?", tenant).toArray().length === 0) {
      throw new Error(`no such tenant: ${tenant}`);
    }
  }
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** How long an invitation to link a chat to a repository can be confirmed: whoever administers the repository may not be about at once. */
export const CHAT_LINK_INVITATION_MS = 24 * 60 * 60_000;
/** How long one opening of an invitation has, from signing in to confirming. */
export const CHAT_LINK_VISIT_MS = 10 * 60_000;
/** How many invitations one chat can have open at a time. */
export const MAX_OPEN_CHAT_LINK_INVITATIONS = 5;
/** How often GitHub is asked to take a visit's token back before what is kept of it is removed all the same. */
export const CHAT_LINK_TOKEN_TRIES = 5;
/** How often a chat's Brain is tried to be told what came of an invitation. */
export const CHAT_LINK_TELL_TRIES = 10;
/** What a request in a chat waits on that waits for the chat to be linked to a repository: the same for every such request, so that one report wakes them all. */
export const linkSubject = (repo: string) => `github-link:${repo.toLowerCase()}`;
/** How long after GitHub did not say a token is no good it is asked again, for that token. */
export const CHAT_LINK_TOKEN_RETRY_MS = 60_000;
/** How many openings of one invitation are under way at a time. */
export const MAX_CHAT_LINK_VISITS = 20;

/** An open invitation: which chat (verified through which app, of which organisation), which repository, to link or to unlink, and until when. */
export type ChatLinkInvitation = { id: string; kind: "link" | "unlink"; tenant: string; chat: string; repo: string; app_id: string; tenant_key: string; until: number; chat_name: string; link_version: string | null; press: string | null; repo_id: number | null };

/** How many messages a conversation is noted as holding something made from, at a time (see noteHolders). */
/** How many messages a conversation's settling writes down at once (and how many a conversation sends in one: see syncHolders). */
export const HOLDERS_AT_ONCE = 50;
/** How many repositories one chat can be linked to. */
export const MAX_CHAT_REPOS = 10;
/** How many repositories a chat may watch at once (RFC #201). */
export const MAX_WATCHED_REPOS = 20;
/** How many watching chats are handed something at a time, and how many such pages at most in one wake-up. */
export const WATCH_PAGE = 25;
const WATCH_PAGES_AT_ONCE = 4;
/** How often a chat's handing is tried, and until when, and how long what was taken in is kept to be known again. */
const WATCH_HANDOFF_TRIES = 8;
export const WATCH_DEADLINE_MS = 24 * 60 * 60_000;
const WATCH_KEPT_MS = 48 * 60 * 60_000;
/** What is opened: issues and pull requests. */
export type BaseKind = "issue" | "pr";
/** The kinds of update a chat may be told of (RFC #231): comments, state changes, review requests and reviews. */
export type CiTicket = {tenant:string;repo:string;repoId:number;number:number;epoch:string;dest:CiDestination};
export type CiDestination = { ticket?:string; scope:string; app:string; org:string; person:string; thread?:string; parent?:string };
export type WatchAspect = "comment" | "state" | "review";
export const WATCH_ASPECTS: WatchAspect[] = ["comment", "state", "review"];
/**
 * What a chat may watch of a repository, each a watch of its own: what is opened, of each base kind, and each kind of
 * update of it (a pull request's reviews only: an issue has none).
 */
export type WatchKind = BaseKind | "issue.comment" | "issue.state" | "pr.comment" | "pr.line" | "pr.state" | "pr.request" | "pr.review";
export const WATCH_KINDS: WatchKind[] = ["issue", "pr", "issue.comment", "issue.state", "pr.comment", "pr.line", "pr.state", "pr.request", "pr.review"];
/**
 * Which aspect a kind of update is of: review requests (brought by pull_request) and reviews (by pull_request_review)
 * are two kinds, each gated by its own event, of the one aspect a person turns on or off.
 */
export const aspectOf = (kind: WatchKind): WatchAspect | undefined => (kind.includes(".") ? (kind.endsWith(".request") ? "review" : kind.endsWith(".line") ? "comment" : (kind.split(".")[1] as WatchAspect)) : undefined);
/** The kinds of update of the base kinds watched, of the aspects asked for. */
export const updateKinds = (bases: BaseKind[], aspects: WatchAspect[]): WatchKind[] => WATCH_KINDS.filter((each) => each.includes(".") && bases.includes(each.split(".")[0] as BaseKind) && aspects.includes(aspectOf(each)!));
/** One kind of what is opened in a repository, as a chat watches it. */
export type RepoWatch = { setup?: Readiness["state"] | null; connector: string; app_id: string; tenant_key: string | null; repo_id: number; repo: string; kind: WatchKind; enabled_at: number; by: string; status: "active" | "waiting" | "ended"; ended_reason: string | null; ended_at: number | null; watch_id: string; until: number | null; gap?: string | null; who?: string | null; card?: string | null };
/** How GitHub's word of one kind reaches here, for a watch being set: it does, or not yet (on which installation, what is missing, who can turn it on, and where). */
export type WatchReach = { ok: true } | { waiting: { installation: string; gap: string[]; who: ("operator" | "installation_owner")[]; setup?: Readiness; page?: string; account?: string; settings?: string } };
/** What is to be said in a chat of its watches' state, by the system, looked at as it is sent. */
export type WatchNotice = { id: string; repo_id: number; repo: string; what: "waiting" | "started" | "more" | "over" | "notset"; detail: Record<string, unknown>; watch_ids: string[] };
type WaitingRow = { tenant: string; chat: string; connector: string; app_id: string; tenant_key: string | null; repo_id: number; repo: string; kind: WatchKind; watch_id: string; who: string | null; told: string | null; gap: string | null; card: string | null };
/** How long a watch waits for GitHub's events, from the last time someone asked for it. */
export const WATCH_WAIT_MS = 7 * 24 * 60 * 60_000;
/** When an installation a watch waits on is looked at again: 2, 4, 8, 16, 32 minutes, then every hour. */
const WAIT_LOOKS_MS = [2, 4, 8, 16, 32, 60].map((minutes) => minutes * 60_000);
/** Which operator's cards have something to do by now (`?`): the batch they are taken in, and what the alarm wakes for. */
const CARD_DUE = "(dirty = 1 OR (next_at <= ? AND (state IN ('pending', 'retired') OR (state = 'sent' AND tries > 0))))";
/** At least this long between two looks at one installation, however often GitHub says it changed. */
const WAIT_LOOK_GAP_MS = 10_000;

/** How the word on the button of an invitation's card begins: it names an invitation, and is no person's own. */
export const CHAT_LINK_PRESS = "link-";
/** Such a word, whole: nothing else is one (a word made for one person's card may begin the same way, and is not of this length and alphabet). */
export const CHAT_LINK_PRESSED = /^link-[0-9a-f]{64}$/;

/** One repository a chat may work on, as the link was made: by whom, and what was verified then of the repository and of the chat (nothing, where an operator made it by hand). */
export type ChatRepoLink = {
  repo: string;
  version: string;
  linked_at: number;
  linked_by: string | null;
  repo_id: number | null;
  installation: string | null;
  app_id: string | null;
  tenant_key: string | null;
  /** Where its repo_id came from: borne out by GitHub as the link was made, or worked out later (see fillRepoId). */
  repo_id_source: "verified" | "inferred" | null;
};

export function registry(env: Env) {
  return env.REGISTRY.getByName("global");
}

function ambientOf(row: Record<string, unknown>): ChatAmbient {
  return { app_id: String(row.app_id), chat: String(row.chat), tenant: String(row.tenant), on: row.on_ === 1, gen: Number(row.gen), by: (row.by_ as string | null) ?? null, at: (row.at as number | null) ?? null, retention_ms: Number(row.retention_ms), decided: row.decided !== 0, announced_gen: Number(row.announced_gen ?? 0), cleared_gen: Number(row.cleared_gen ?? 0), ready_gen: Number(row.ready_gen ?? 0), conf: Number(row.conf ?? 0), announce: row.announce === 1 };
}
