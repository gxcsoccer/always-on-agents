import type { BrainAgent } from "./brain/agent";
import type { Registry } from "./registry";
import type { DoubaoGrant } from "./connectors/doubao";
import type { GithubGrant } from "./connectors/github-grant";
import type { FeishuGrant } from "./connectors/feishu-grant";
import type { FeishuLink } from "./connectors/feishu-link";
import type { TaskSandbox } from "./workers/sandbox/task";

export interface Env {
  PUBLIC_AUTH_CARD?: string;
  ASSETS?: Fetcher;
  WEB_GOOGLE_CLIENT_ID?: string;
  BRAIN: DurableObjectNamespace<BrainAgent>;
  TASKS: DurableObjectNamespace<TaskSandbox>;
  REGISTRY: DurableObjectNamespace<Registry>;
  FEISHU_LINKS: DurableObjectNamespace<FeishuLink>;
  /** Which version of the Worker this code is, where the platform says: see wrangler.jsonc. */
  VERSION?: { id: string; timestamp?: string };
  FEISHU_GRANTS: DurableObjectNamespace<FeishuGrant>;
  DOUBAO_GRANTS: DurableObjectNamespace<DoubaoGrant>;
  GITHUB_GRANTS: DurableObjectNamespace<GithubGrant>;
  CHECKPOINTS: R2Bucket;

  /** Where model calls go. The Brain calls it directly; the sandbox proxy adds the key for this host. */
  OPENAI_BASE_URL: string;
  OPENAI_API_KEY: string;
  /** "shadow" owns passive definitions; "dispatch" also admits verified events and ticks. */
  TEAM_WORKFLOWS?: string;
  /** "off" (default) | "shadow" | "active": ontology-driven workflow filters, custom playbooks and read-only operational linking. */
  WORKFLOW_ONTOLOGY?: string;
  RUN_OUTCOMES?: string;
  /** Per-agent console directory pilot configuration. Absence leaves native paths alone. */
  CONSOLE_CHANNEL_DIRECTORY?: string;
  CONSOLE_CROSS_PLACE_WORKS?: string;
  /** Explicit tenant allowlist for stopping timers from the console. */
  CONSOLE_TIMER_STOP?: string;
  /** Comma-separated tenant IDs enabled for self-service web/Feishu identity linking. */
  PERSON_IDENTITY_LINKING?: string;
  /** Versioned AES keys for the identity module, supplied as a Worker secret. */
  PERSON_LINK_TOKEN_KEYS?: string;
  BRAIN_MODEL: string;
  /** Optional: a cheap model that first filters updates of watched repositories before they are judged (RFC #231); unset, none is filtered first. */
  WATCH_FILTER_MODEL?: string;
  /** The model that judges, apart, whether a person means to read a repository they did not write out this time (RFC #236); the brain's own where unset. */
  INTENT_MODEL?: string;
  /** "1": a step of a write moved against its table is an error, not left as it was (the tests run so). */
  STRICT_TRANSITIONS?: string;
  WORKER_MODEL: string;

  /** Guards the admin API: creating tenants and inspecting state. */
  ADMIN_KEY: string;
  GITHUB_WEBHOOK_SECRET?: string;
  /** Enables App COMMENT reviews requested from Feishu. */
  GITHUB_FEISHU_PR_REVIEWS?: string;
  /** Enable self-service GitHub App capability guidance only on explicitly enabled deployments. */
  GITHUB_CAPABILITY_GUIDANCE?: string;
  /** The GitHub App the agent acts as. With these set, tokens are issued per installation and per repository. */
  GITHUB_APP_ID?: string;
  GITHUB_APP_PRIVATE_KEY?: string;
  /** The same App's client id and secret: for acting as a person who authorised it (see connectors/github-grant.ts). */
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** The agent's account name on GitHub (an App's bot is `<app-slug>`), used to recognise mentions. */
  GITHUB_BOT_HANDLE?: string;
  /** "on": a pull request that is opened or pushed to is brought before the agent by itself. Anything else: only when someone asks it there. */
  GITHUB_AUTO_REVIEW?: string;
  /** JSON rollout entries pinned to a tenant, numeric repository id and activation epoch. */
  GITHUB_CI_FOLLOWUP?: string;
  /** Independently opt a repository and intake epoch into repair preparation or approved pushes. */
  GITHUB_CI_REPAIR?: string;
  /** The address commits are made under; for an App, `<bot user id>+<app-slug>[bot]@users.noreply.github.com`. */
  GITHUB_BOT_EMAIL?: string;
  /** Optional: a regular expression for shell commands inside the sandbox that a person must approve. Default: none. */
  GATE_HOLD_PATTERN?: string;
  /**
   * Where this deployment is reached from outside, such as https://agent.example.com. Needed for
   * anything that sends a person's browser back here, such as authorising access to their documents.
   */
  PUBLIC_ORIGIN?: string;
  /** Seals the tokens people's authorisations produce. At least 32 characters; keep it out of storage. */
  GRANTS_KEY?: string;
  /**
   * Connectors this deployment has turned off, by name, separated by commas or spaces (e.g. "doubao"). One turned off
   * is offered to nobody (its tools, and any worker that works through them), and answers nothing under /v1/<name>/,
   * nor does its own upkeep. Unset: every connector is on. What was already under way is left to end as it ends.
   */
  CONNECTORS_OFF?: string;
  /** Comma-separated github-read, github-write and github-triggers modes, optionally suffixed with -shadow.
   * An unset or invalid list serves all native handlers. An invalid list logs one error per isolate. */
  CONNECTOR_DECLARATIONS?: string;
  /** A single deployment-wide token, used only when no App is configured. For local development. */
  GITHUB_TOKEN?: string;
}

export const teamWorkflowsEnabled = (env: Pick<Env,"TEAM_WORKFLOWS">) => env.TEAM_WORKFLOWS === "shadow" || env.TEAM_WORKFLOWS === "dispatch";
export const workflowOntologyEnabled = (env: Pick<Env,"WORKFLOW_ONTOLOGY">) => env.WORKFLOW_ONTOLOGY === "shadow" || env.WORKFLOW_ONTOLOGY === "active";
export const workflowOntologyActive = (env: Pick<Env,"WORKFLOW_ONTOLOGY">) => env.WORKFLOW_ONTOLOGY === "active";

export function timerStopEnabled(env: Pick<Env, "CONSOLE_TIMER_STOP">, tenant: string) {
  return !!tenant && (env.CONSOLE_TIMER_STOP ?? "").split(/[\s,]+/).includes(tenant);
}
