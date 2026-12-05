import { bindAuthority } from "../connector-authority";
import type { Ctx } from "./declarations";
import type { ConnectorViewer } from "../connector-viewer";
import { apiError, apiJson, invisible } from "../connector-viewer";
import type { Env } from "../env";
import { registry } from "../registry";
import { appSetup, installationState, type InstallationState, type AppSetup } from "./github-app";
import { githubRegistration } from "./github-declarations";
import { verifiedGithubEntry } from "./github-viewer";
import { grantName, repositoryOf } from "./github-grant";
import { guidanceEnabled, missing, readiness, watchRequirements, WATCH_EVENTS, type AppEvent, type Readiness } from "./github-capabilities";
import { hookFor, hookTakes } from "./github-watch";
import type { CapabilityFacts, Connection, Tool, Trigger } from "./declarations";

type Action = Tool | Trigger;
type Evidence = { installed: InstallationState; app?: AppSetup; private: boolean; hook: Awaited<ReturnType<typeof hookFor>>;
  operator: boolean; owner: boolean; at: number };
type Row = { action: string; kind: Action["kind"]; label: Action["label"]; required: CapabilityFacts; granted: CapabilityFacts | null;
  state: Readiness["state"]; reason: string; observedAt: number | null; fixLink: string | null };

const reasons: Record<Readiness["state"], string> = {
  ready: "requirements_met", operator: "app_configuration_missing", installation_owner: "installation_permissions_missing",
  syncing: "awaiting_propagation", unknown: "provider_evidence_unavailable",
};
const connection = githubRegistration.bundle.declarations.find((d): d is Connection => d.kind === "connection")!;
const actions = githubRegistration.bundle.declarations.filter((d): d is Action => d.kind === "tool" || d.kind === "trigger");
const needs = new Map(connection.requirements.map(n => [n.key,n]));

function required(action: Action, seen?: Evidence): CapabilityFacts {
  const facts: CapabilityFacts = { events: [], permissions: {} };
  const kind = action.key.startsWith("watch.") ? action.key.slice(6) : "";
  const watch = Object.hasOwn(WATCH_EVENTS, kind) ? kind as keyof typeof WATCH_EVENTS : undefined;
  const delivered = seen && watch && seen.installed.state === "ok" &&
    missing(watchRequirements(watch, false, seen.private), seen.installed) && hookTakes(seen.hook, watch);
  for (const key of action.needs) {
    const n = needs.get(key)!;
    if (n.when === "usesInstallationWebhook" && delivered) continue;
    if (n.when === "usesPrivateInstallationRead" && seen && !seen.private) continue;
    for (const event of n.events) if (!facts.events.includes(event)) facts.events.push(event);
    for (const [k, level] of Object.entries(n.permissions)) if (facts.permissions[k] !== "write") facts.permissions[k] = level;
  }
  facts.events.sort();
  return facts;
}

async function actionReadiness(action: Action, seen?: Evidence, unavailable = "select_repository"): Promise<Row> {
    const req = required(action, seen);
    const row: Row = { action: action.key, kind: action.kind, label: action.label, required: req, granted: null,
      state: "unknown", reason: seen ? reasons.unknown : unavailable, observedAt: null, fixLink: null };
    if (!seen) return row;
    if (action.kind === "tool" && action.identities.every(i => i === "personalOAuth")) {
      row.reason = "personal_authorization_not_checked";
      return row;
    }
    if (seen.installed.state !== "unknown") row.observedAt = seen.at;
    if (seen.installed.state !== "ok") {
      if (seen.installed.state === "suspended") row.reason = "installation_suspended";
      if (seen.installed.state === "gone") row.reason = "installation_gone";
      return row;
    }
    const installed = seen.installed;
    const relevant: CapabilityFacts = { events: req.events.filter(e => installed.events.includes(e)), permissions: {} };
    for (const k of Object.keys(req.permissions)) {
      const level = installed.permissions[k];
      if (level === "read" || level === "write") relevant.permissions[k] = level;
    }
    row.granted = relevant;
    // The legacy checker handles one event per requirement. Evaluate the aggregate
    // permissions once and each event separately, preserving its gap ownership.
    const checks = [{ permissions: req.permissions }, ...req.events.map(event => ({ permissions: {}, event: event as AppEvent }))];
    const states = await Promise.all(checks.map(f => readiness(f, installed, async () => seen.app)));
    row.state = (["operator","installation_owner","unknown","syncing","ready"] as const).find(s => states.some(r => r.state === s))!;
    row.reason = reasons[row.state];
    if (row.state === "operator" && seen.operator) row.fixLink = seen.app?.settings ?? null;
    if (row.state === "installation_owner" && seen.owner) row.fixLink = installed.html_url ?? null;
    return row;
}

export async function githubReadinessRows(seen?: Evidence, unavailable = "select_repository"): Promise<Row[]> {
  return Promise.all(actions.map(action => actionReadiness(action,seen,unavailable)));
}

/** A port belongs to one declared action and the evidence gathered for this viewer and repository. */
export async function githubReadinessPort(ctx: Ctx, actionKey: string, seen?: Evidence) {
  const action = actions.find(action => action.key === actionKey);
  const row = action && await actionReadiness(action,seen);
  return bindAuthority(ctx,"github",connection.key,{ readiness(keys) {
    if (!row || !action || keys.length !== action.needs.length ||
        new Set(keys).size !== keys.length || !keys.every(k => action.needs.includes(k))) return null;
    return {state:row.state, required:row.required, granted:row.granted, observedAt:row.observedAt, fixLink:row.fixLink};
  } });
}

export async function githubReadiness(url: URL, viewer: ConnectorViewer, env: Env) {
  const repos = url.searchParams.getAll("repository");
  if ([...url.searchParams.keys()].some(k => k !== "repository") || repos.length > 1 ||
    (repos.length === 1 && (!/^[A-Za-z0-9-]{1,100}\/[\w.-]{1,100}$/.test(repos[0]) || /^\.{1,2}$/.test(repos[0].split("/")[1]))))
    return apiError(400, "invalid_query", "Select one repository using owner/name.");
  const response = async (resource: { repository: string; id: number } | null, evidence?: Evidence, why?: string) =>
    apiJson({ connector: "github", agent: viewer.tenant, resource, eventId: null, traceId: null, actions: await githubReadinessRows(evidence, why) });
  if (!repos.length) return response(null);
  const db = registry(env);
  const repo = await repositoryOf(env, viewer.tenant, repos[0].toLowerCase(), "viewer");
  if (repo === "unknown") return apiError(503, "temporarily_unavailable", "Repository visibility could not be verified.");
  if (repo === "not_connected") return invisible();
  const verified = await verifiedGithubEntry(env, viewer.tenant, viewer.entry);
  const name = verified && await grantName(verified);
  const grant = name ? env.GITHUB_GRANTS.getByName(name) : undefined;
  if (repo.private && viewer.role === "member") {
    const access = await grant?.sees(repo.name, repo.id);
    if (access === "later" || access === "unreachable") return apiError(503, "temporarily_unavailable", "Repository visibility could not be verified.");
    if (!access || typeof access !== "object") return invisible();
  }
  const { installation, name: repoName } = repo;
  const resource = { repository: repoName, id: repo.id };
  async function stillVisible() {
    if (viewer.role === "agentAdmin" && (!viewer.entry || !await db.isConnectorAdmin(viewer.tenant, viewer.entry))) return false;
    if (installation) return await db.tenantForGithubInstallation(installation) === viewer.tenant;
    return (await db.githubRepo(repoName))?.tenant === viewer.tenant;
  }
  if (!await stillVisible()) return invisible();
  if (!guidanceEnabled(env)) return response(resource, undefined, "capability_guidance_disabled");
  if (!repo.installation) return response(resource, undefined, "installation_evidence_unavailable");
  const installed = await installationState(env, repo.installation);
  const hook = await hookFor(env, viewer.tenant, repo.name);
  const app = installed.state === "ok" ? await appSetup(env) : undefined;
  const operator = viewer.role === "operator" || (!!verified && (await db.operatorContacts())
    .some(c => c.connector === "feishu" && c.app_id === verified.chat_app_id && c.open_id === verified.open_id));
  let owner = false;
  if (installed.state === "ok" && installed.owner && grant && verified) {
    const status = await grant.status();
    const link = status.account !== undefined && await db.githubPersonGrant(viewer.tenant, String(status.account));
    if (status.authorised && status.account !== undefined && link && link.grant === name) {
      const recipient = await grant.installationOwnerContact(viewer.tenant, status.account, link.binding, installed.owner);
      owner = recipient?.app === verified.chat_app_id && recipient?.person === verified.open_id;
    }
  }
  if (!await stillVisible()) return invisible();
  return response(resource, { installed, app, private: repo.private, hook, operator, owner, at: Date.now() });
}
