/**
 * GitHub as the person: what the agent does on GitHub in a person's own name, where they ask for
 * it in a chat, under an authorisation they gave the deployment's GitHub App themselves.
 *
 * This plugs into a chat connector (see `Connector.serves`): the chat says who the person is, and
 * this adds something the agent can do for them: opening an issue, and commenting on one (or on
 * a pull request).
 *
 * What the person gives is a user access token of the App. It can do whatever the App may do,
 * wherever the person may: more than opening issues. What keeps it to that is this code, which
 * makes one write, to one of two fixed routes, with a title and a body, or a body; the token is kept in the person's
 * grant object, sealed, and is used there and nowhere else. See
 * docs/design/github-as-the-person.zh-CN.md.
 */
import { DurableObject } from "cloudflare:workers";

import type { Env } from "../env";
import { type InboundEvent, type Scope, scopeName } from "../events";
import { registry } from "../registry";
import { chatFactsFor, personInChat } from "./feishu-api";
import { MENTION, prose } from "./markdown";
import { chatIs } from "./feishu-docs";
import { searchOf } from "./github-search";
import { challengeOf, grantsKey, lifetime, open, random, seal } from "./feishu-grant";
import { inert, retryAt } from "./github";
import { githubTokenFor } from "./github-app";
import { type ConnectorTool, DeliveryDeferred, type Ended, type Holds, type Invitation, type Pressed, type Presser, type ToolContext, type Waiting } from "./types";

const AUTHORIZE = "https://github.com/login/oauth/authorize";
const TOKEN = "https://github.com/login/oauth/access_token";
const API = "https://api.github.com";
const INVITATION_TTL_MS = 10 * 60_000;
/** How long whoever came back through an invitation has to say that the account is to be used. */
const CONFIRM_MS = 5 * 60_000;
/** How long an invitation is kept after its time: for as long as a request could still wait on it. */
const INVITATION_KEPT_MS = 60 * 60_000;
const MAX_INVITATIONS = 100;
/** One limit for the whole of a request, whatever it waits on. */
const LIMIT_MS = 60 * 60_000;
const KEPT_AFTER_MS = 2 * 60 * 60_000;
const EXPIRY_MARGIN_MS = 60_000;
const MAX_OPS = 30;
const MAX_TITLE = 256;
const MAX_BODY = 30_000;
/** How many pages of an issue's comments are gone through to find one again. */
const FIND_PAGES = 10;
/** How many pieces of work may be lent it at a time. */
const MAX_LENT = 50;

/** A person as the chat connector verified them, in one tenant. */
interface Who {
  tenant: string;
  chat_app_id: string;
  tenant_key: string;
  open_id: string;
}

/**
 * One issue asked for: what is to be created, fixed as it is first asked for, and how far it got.
 * "asked": nothing sent. "posting": about to be sent, or sent and not heard back. "posted": it is
 * there. "lost": it may or may not be there. "failed": it is certainly not there.
 */
export interface Op {
  repo: string;
  /** The repository by GitHub's own number: a name can come to mean another one. */
  repo_id: number;
  private: boolean;
  title: string;
  body: string;
  stage: "asked" | "posting" | "posted" | "lost" | "failed";
  why?: string;
  issue?: { number: number; url: string };
  /** A comment, not an issue (none: an issue, as every one kept before there were comments). On which issue or pull request, by its number. */
  kind?: "comment";
  number?: number;
  /** What it is a comment on, as the person's own token saw it just before it was sent. */
  target?: { title: string; url: string };
  comment?: { id: number; url: string };
  created_at: number;
  deadline: number;
  generation: number;
  /** The GitHub account it was sent as, by number, once it was sent. */
  account?: number;
  /** The conversation it was asked in, by the scope name of its Brain. */
  brain?: string;
  /**
   * Set where the person had not named the repository whole themselves: what is to be created
   * was put before them, and is created only once they have pressed "confirm" on that very card.
   * Kept with the issue as it was first asked for, which nothing changes afterwards: what they
   * confirm is this repository (by its number), this title and this body, and nothing else is
   * ever sent on the strength of it.
   */
  confirm?: Confirm;
}

/**
 * The person's confirmation of one issue, asked for on a card only they are shown.
 *
 * `id` names it where the request waits on it; `approve` and `cancel` are the two words the
 * card's buttons carry. All three are made afresh and at random, say nothing, and are looked up
 * only here, in the object that is this person's own (found from who Feishu says pressed, never
 * from the card): whose it is, where it was asked, which call, which repository and what text are
 * what this record says, not what a press brings.
 * "shown": before them, undecided. "approved": they pressed confirm, in time. Anything else is
 * over and creates nothing: they pressed cancel; its time ran out; or another issue was asked for
 * in the same conversation since (a draft put right, another repository), which this one's
 * confirmation is never taken for.
 */
/** Why a draft, found as it was to be put before the person to be something that cannot be done, is over: then told by the tool (see GithubGrant.confirmed). */
const SEEN_UNDOABLE = ["no_target", "no_comment", "no_access", "moved", "left", "revoked", "changed_since_shown"];

/** Until when GitHub's answer holds it off (a rate limit, by GitHub's own word), whatever its status; undefined where it does not. */
async function limited(response: Response): Promise<number | undefined> {
  if (response.status !== 403 && response.status !== 429) return undefined;
  return retryAt(response, await response.clone().text().catch(() => ""));
}

/** Whether two drafts are of the same kind and, for comments, on the same one: one takes the other's place only then. */
function sameKind(a: { kind?: "comment"; repo?: string; repo_id?: number; number?: number }, b: { kind?: "comment"; repo?: string; repo_id?: number; number?: number }): boolean {
  if ((a.kind ?? "issue") !== (b.kind ?? "issue")) return false;
  if (a.kind !== "comment") return true;
  return a.number === b.number && (a.repo_id !== undefined && b.repo_id !== undefined ? a.repo_id === b.repo_id : a.repo === b.repo);
}

export interface Confirm {
  id: string;
  approve: string;
  cancel: string;
  state: "shown" | "approved" | "cancelled" | "expired" | "superseded";
  expires_at: number;
  decided_at?: number;
  /** The repository as GitHub writes its name, for the card. */
  name: string;
  /** The conversation within the Brain it was asked in, and whether several people share it. */
  session: string;
  /** The run it was asked in: what is asked for together, in one run, is so many things, none in another's place. */
  run?: string;
  where: "private" | "chat";
  /** The body as the call that asked for it gave it, before anything was made of it: by this the same call made again is told from another draft (see `retire`). */
  raw?: string;
  /** What its card showed, as it was first put together for sending: any later sending of the same card shows exactly this or nothing. */
  preview?: { account: number; login: string; private: boolean; target?: { title: string; url: string; pull: boolean } };
  /** The GitHub account it was shown as being done as, by number, where the person had authorised one by then: it is done as that one, or not at all. */
  account?: number;
  login?: string;
}
/** How long a confirmation card can be pressed. */
const CONFIRM_TTL_MS = 15 * 60_000;
/**
 * How much of a draft (repository, title and body, as they are written into a card) can be put
 * before a person whole: under what the chat service takes for one card, with room for the card's
 * own words. A longer one is not shown shortened; it is not put before them at all.
 */
const MAX_CONFIRM_BYTES = 20_000;
export const confirmable = (name: string, title: string, body: string) => new TextEncoder().encode(JSON.stringify([name, title, body])).length <= MAX_CONFIRM_BYTES;
const ENDED: Op["stage"][] = ["posted", "lost", "failed"];

interface Stored {
  who: Who;
  generation: number;
  pending: { nonce: string; verifier: string; redirect: string; expires_at: number; state?: "taken" | "done" | "refused"; at?: number; brain?: string; call?: string; what?: { text: string; where: "private" | "chat"; action?: string }; held?: Held }[];
  /** `refresh`: absent where the App's tokens do not run out. `account`: whose it is on GitHub, by number. */
  /** `mark`: which giving of the authorisation this is. Made as it is given, kept through every renewal, and never the same for one given anew. */
  grant?: { access: string; refresh?: string; version: string; expires_at: number; refresh_expires_at?: number; since: number; account: number; login: string; mark?: string };
  /** The GitHub account that is this person's in the tenant, by number: from when they first authorised as it until they give it up, whatever becomes of the tokens meanwhile. */
  bound?: number;
  /** Which binding of that account to this person it is, as the registry's note of it says (see Registry.claimGithubPerson). */
  binding?: string;
  /** Word owed of a change, to each conversation that waits on this person's authorisation, until each has heard. */
  owed?: { event: string; attempts: number; to: string[] };
}

/** What GitHub gave for an invitation someone came back through, kept until that someone has said the account is to be used: `confirm` is known to their browser alone. */
type Held = Pick<NonNullable<Stored["grant"]>, "access" | "refresh" | "version" | "expires_at" | "refresh_expires_at" | "account" | "login"> & { confirm: string; until: number };
type Acting = { token: string; version: string; account: number; login: string };

type Issued = { access_token: string; expires_in?: number; refresh_token?: string; refresh_token_expires_in?: number };

const same = (a: Who, b: Who) => a.tenant === b.tenant && a.chat_app_id === b.chat_app_id && a.tenant_key === b.tenant_key && a.open_id === b.open_id;
export const headersFor = (token: string) => ({ authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "x-github-api-version": "2022-11-28" });
/** One call to GitHub's API. A redirect is not followed: the token goes to the address asked and no other. */
export const github = (token: string, path: string, init: RequestInit = {}) => fetch(`${API}${path}`, { ...init, redirect: "manual", headers: { ...headersFor(token), ...(init.body ? { "content-type": "application/json" } : {}) }, signal: AbortSignal.timeout(20_000) });

function tokensOf(issued: Issued, now: number) {
  // An App whose tokens do not run out gives no lifetime and nothing to renew with.
  return { expires_at: lifetime(issued.expires_in) ? now + lifetime(issued.expires_in) * 1_000 : Number.MAX_SAFE_INTEGER, ...(lifetime(issued.refresh_token_expires_in) ? { refresh_expires_at: now + lifetime(issued.refresh_token_expires_in) * 1_000 } : {}) };
}

export class GithubGrant extends DurableObject<Env> {
  /** Renewals and sends under way in this instance: a second asker waits for the first, and nothing is done twice. */
  #renewing?: Promise<Acting | "later" | undefined>;
  /** Confirmations of an account under way in this instance: each waits for the one before it. */
  #installing: Promise<unknown> = Promise.resolve();
  #posting = new Map<string, Promise<Op | "unauthorised" | "later" | "held" | undefined>>();

  /** Makes an invitation for this person to authorise, for one request. */
  async invite(who: Who, redirect: string, generation: number, what: { brain: string; call: string; text: string; where: "private" | "chat"; action?: string }): Promise<"superseded" | "full" | { nonce: string; expires_at: number; generation: number }> {
    const stored = (await this.#load()) ?? { who, generation: 1, pending: [] };
    if (!same(stored.who, who)) throw new Error("this authorisation belongs to someone else");
    if (stored.generation !== generation || (stored.grant && this.#usable(stored.grant))) return "superseded";
    const now = Date.now();
    stored.pending = stored.pending.filter((each) => each.expires_at + INVITATION_KEPT_MS > now);
    // One for each request: the card says which it is for. The same call made again has the same one.
    let pending = stored.pending.find((each) => !each.state && each.redirect === redirect && each.expires_at - now > 3 * 60_000 && each.brain === what.brain && each.call === what.call);
    if (!pending) {
      if (stored.pending.length >= MAX_INVITATIONS) return "full";
      pending = { nonce: random(32), verifier: random(48), redirect, expires_at: now + INVITATION_TTL_MS, brain: what.brain, call: what.call, what: { text: what.text.slice(0, 80), where: what.where, ...(what.action ? { action: what.action.slice(0, 160) } : {}) } };
      stored.pending = [...stored.pending, pending];
    }
    void this.ctx.storage.put("grant", stored);
    return { nonce: pending.nonce, expires_at: pending.expires_at, generation: stored.generation };
  }

  /** What to show for one invitation, made as it is sent; null once it can no longer be used. */
  async card(name: string, nonce: string): Promise<Invitation | null> {
    const stored = await this.#load();
    const pending = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !pending || pending.state || pending.expires_at <= Date.now() || !this.env.GITHUB_CLIENT_ID) return null;
    if (stored.grant && this.#usable(stored.grant)) return null;
    const about = pending.what ? `\n\n这次是为了你说的：「${pending.what.text}」。${pending.what.where === "chat" ? "这是你在群里提出的，结果会回到那个群里。" : "结果会发在你和我的这个私聊里。"}` : "";
    const url = `${AUTHORIZE}?${new URLSearchParams({ client_id: this.env.GITHUB_CLIENT_ID, redirect_uri: pending.redirect, state: `${name}.${pending.nonce}`, code_challenge: await challengeOf(pending.verifier), code_challenge_method: "S256" })}`;
    return {
      title: "需要你的 GitHub 授权",
      // What it is for, in the words of what was asked: an issue, or a comment and where (as the person themselves named it).
      text: `要以你的名义${pending.what?.action ?? "在 GitHub 上建 issue"}，需要你先授权。\n\n授权是给这个 GitHub 应用的：它在 GitHub 上被允许做的事，在你有权限的仓库里都能以你的身份做，不只是建 issue 或评论。我只用它来做你明确要求的这件事。${about}`,
      action: { label: "去授权", url },
      note: "链接 10 分钟内有效。请只由你本人打开，不要转给别人：谁打开并确认，就是把谁的 GitHub 账号交给你在这里使用。授权完成后我会接着处理，你不用再发一遍；其他正在等你这份授权的事也会一起继续。之后随时可以让我取消，或在 GitHub 的 Settings → Applications 里撤销。",
    };
  }

  /** Takes an invitation out, once. */
  async redeem(nonce: string): Promise<{ who: Who; verifier: string; redirect: string; generation: number } | null> {
    const stored = await this.#load();
    const found = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !found || found.state || found.expires_at <= Date.now()) return null;
    if (stored.grant && this.#usable(stored.grant)) return null;
    found.state = "taken";
    void this.ctx.storage.put("grant", stored);
    return { who: stored.who, verifier: found.verifier, redirect: found.redirect, generation: stored.generation };
  }

  /**
   * Keeps, aside, what GitHub gave for an invitation someone came back through. Nothing is acted
   * with yet: whoever came back is first shown which account it is and asked whether it is to be
   * used (they may have been handed someone else's link). Gives what their browser has to bring back.
   */
  async hold(nonce: string, generation: number, issued: Issued, account: { id: number; login: string }): Promise<string | undefined> {
    const key = await this.#key();
    const version = random(16);
    const access = await seal(key, issued.access_token, version);
    const refresh = issued.refresh_token ? await seal(key, issued.refresh_token, version) : undefined;
    const stored = await this.#load();
    const through = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || stored.generation !== generation || through?.state !== "taken" || through.held) return undefined;
    through.held = { access, ...(refresh ? { refresh } : {}), version, ...tokensOf(issued, Date.now()), account: account.id, login: account.login, confirm: random(32), until: Date.now() + CONFIRM_MS };
    void this.ctx.storage.put("grant", stored);
    return through.held.confirm;
  }

  /**
   * The person said the account is to be used: it becomes theirs in this tenant, if it is nobody
   * else's there and they have no other, and what was held becomes their grant. "another": it is
   * not theirs to have. Nothing where there is nothing held under that word (any more).
   */
  install(nonce: string, confirm: string): Promise<"done" | "another" | undefined> {
    // One at a time, from asking the registry for the note to writing here or taking the note
    // back: two confirmations of the same giving-up count are given the same binding, and one
    // that fails must not take back a note the other is about to hold.
    const next = this.#installing.then(
      () => this.#install(nonce, confirm),
      () => this.#install(nonce, confirm),
    );
    this.#installing = next.catch(() => undefined);
    return next;
  }

  async #install(nonce: string, confirm: string): Promise<"done" | "another" | undefined> {
    const held = (stored: Stored | undefined) => {
      const through = stored?.pending.find((each) => each.nonce === nonce);
      return stored && through?.state === "taken" && through.held && through.held.confirm === confirm && through.held.until > Date.now() ? through : undefined;
    };
    const before = await this.#load();
    const first = held(before);
    if (!before || !first?.held) return undefined;
    const name = await grantName(before.who);
    const account = String(first.held.account);
    const claimed = await registry(this.env).claimGithubPerson(before.who.tenant, account, name, random(16), before.generation);
    if (!claimed) return "another";
    const now = Date.now();
    // As things are now: the grant may have been taken away while that was asked.
    // A new giving of the authorisation. Whatever was lent under one before it is not lent under
    // this one: it is stopped, in the same step as this is written.
    const written = await this.#withdraw((stored) => {
      const through = held(stored);
      if (!stored || !through?.held || stored.generation !== before.generation) return false;
      const { confirm: _spent, until: _over, ...grant } = through.held;
      delete through.held;
      through.state = "done";
      through.at = now;
      stored.grant = { ...grant, since: now, mark: random(16) };
      stored.bound = grant.account;
      stored.binding = claimed.binding;
      stored.owed = this.#owed(stored, grant.version);
      void this.ctx.storage.put("grant", stored);
      return true;
    });
    if (!written) {
      // The note made for this try is taken back, unless another try of the same giving-up count
      // has meanwhile been confirmed under that same binding: then the note is that one's, the
      // grant holds it, and it stays. (Looked at now, as the grant stands.)
      const now = await this.#load();
      const held = now !== undefined && now.bound === Number(account) && now.binding === claimed.binding;
      if (claimed.how === "new" && !held) await registry(this.env).releaseGithubPerson(name, account, claimed.binding, before.generation);
      return undefined;
    }
    void this.ctx.storage.setAlarm(now);
    return "done";
  }

  /** An invitation someone came back through came to nothing. Says how it stands after this. */
  async refuse(nonce: string): Promise<"done" | "refused" | undefined> {
    const stored = await this.#load();
    const through = stored?.pending.find((each) => each.nonce === nonce);
    if (!stored || !through || through.state !== "taken") return through?.state === "done" || through?.state === "refused" ? through.state : undefined;
    through.state = "refused";
    delete through.held;
    stored.owed = this.#owed(stored, `refused:${nonce}`);
    void this.ctx.storage.put("grant", stored);
    void this.ctx.storage.setAlarm(Date.now());
    return "refused";
  }

  /** Whether the person's authorisation stands now, for a request that was shown one invitation. */
  async covers(generation: number, nonce: string): Promise<Holds> {
    const stored = await this.#load();
    if ((stored?.generation ?? 1) !== generation) return { state: "gone" };
    const shown = stored?.pending.find((each) => each.nonce === nonce);
    if (!shown) return { state: "gone" };
    if (shown.state === "refused") return { state: "gone", refused: true };
    if (shown.state === "taken") return { state: "not_yet", again_in_ms: 3_000 };
    if (!stored?.grant || !this.#usable(stored.grant)) return { state: "not_yet" };
    return { state: "holds", since: shown.state === "done" && shown.at ? Math.min(shown.at, stored.grant.since) : stored.grant.since };
  }

  /** Which generation this is, and whether there is a token to act with now (renewed, if it had run out): "later" where that cannot be told just now. */
  async standing(): Promise<{ generation: number; authorised: boolean | "later" }> {
    const stored = await this.#load();
    const held = await this.#token();
    return { generation: stored?.generation ?? 1, authorised: held === "later" ? "later" : held !== undefined };
  }

  /** Forgets the tokens and closes every open invitation, and the account is no longer this person's here. Only here: GitHub's own record of the authorisation is the person's to remove. */
  /** `only`: where the reason is about one GitHub account (it was revoked there), and the person may hold another by now. */
  async drop(only?: number): Promise<void> {
    let was: { who: Who; bound?: number; binding?: string; generation: number } | undefined;
    await this.#withdraw((stored) => {
      if (!stored || (only !== undefined && stored.bound !== only)) return false;
      was = { who: stored.who, bound: stored.bound, binding: stored.binding, generation: stored.generation };
      const owed = this.#owed(stored, `dropped:${stored.generation + 1}`);
      void this.ctx.storage.put("grant", { ...stored, generation: stored.generation + 1, pending: [], grant: undefined, bound: undefined, binding: undefined, owed });
      return true;
    });
    if (!was) return;
    void this.ctx.storage.setAlarm(Date.now());
    // That account, and no other they may have come to hold since.
    // (Given up outright, whatever is noted as theirs goes: also what a binding that was interrupted half-way left behind.)
    // (By that account where there was one, so that a note made anew meanwhile, of their authorising again, is not taken away with the old one.
    // Where none was bound, whatever is noted as theirs goes: what a binding interrupted half-way left behind.)
    // And by which binding it was: a note of the same account made since, of their binding it again, is another, and stays.
    if (only === undefined || was.bound !== undefined) await registry(this.env).releaseGithubPerson(await grantName(was.who), was.bound === undefined ? undefined : String(was.bound), was.bound === undefined ? undefined : was.binding, was.generation);
  }

  /**
   * Who, in the chat, a GitHub account is: the person this grant is of, while that account is
   * theirs here (from when they authorised as it until they give it up). None for any other account.
   */
  async personOf(account: number): Promise<{ person: string; binding: string } | null> {
    const stored = await this.#load();
    return stored && stored.bound === account ? { person: stored.who.open_id, binding: stored.binding ?? "" } : null;
  }

  /**
   * Whether this person can push to a repository, as GitHub says now of their own token. `as`:
   * the account they have to be (where what is asked about was written as that account).
   */
  async canPush(repo: string, as?: number, binding?: string): Promise<"yes" | "no" | "unconnected" | "unknown"> {
    const held = await this.#token();
    if (held === "later") return "unknown";
    if (!held || (as !== undefined && held.account !== as)) return "unconnected";
    // (And, where what is asked about was written under one binding of the account to them, still under that one.)
    if (binding !== undefined && ((await this.#load())?.binding ?? "") !== binding) return "unconnected";
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${repo}`);
    } catch {
      return "unknown";
    }
    if (seen.status === 401) return await this.#refused(held.version), "unconnected";
    if (seen.status === 404 || seen.status === 403 || (seen.status >= 300 && seen.status < 400)) return "no";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { permissions?: { push?: unknown } } | null) : null;
    if (!found) return "unknown";
    // As it stands now: taken away, or replaced, while GitHub was asked, what it said is of an authorisation that is no longer the one held.
    if ((await this.#load())?.grant?.version !== held.version) return "unknown";
    return found.permissions?.push === true ? "yes" : "no";
  }

  /**
   * Whether this person may confirm an invitation to link a chat and a repository (or to take the
   * link away), by what GitHub says to their own token: asked here, where the token is kept, in
   * the very way the page asks as it confirms (see `judged`). With what was seen where they may;
   * otherwise only that they may not, or that it is not known. Never where confirming would also
   * connect an installation. And only if the authorisation asked with is still the one held once
   * GitHub has answered.
   */
  async administers(invitation: import("../registry").ChatLinkInvitation): Promise<{ repo_id: number; installation?: string; login: string } | "unconnected" | "no" | "unknown"> {
    const held = await this.#token();
    if (held === "later") return "unknown";
    if (!held) return "unconnected";
    const { judged } = await import("./github-link");
    // (Both asked at once: the press is answered within a short time, and neither waits on the other.)
    const [seen, asked] = await Promise.all([judged(this.env, invitation, held.token), github(held.token, "/user").catch(() => undefined)]);
    // GitHub no longer takes their token: the authorisation is over, as wherever else that is found out.
    if (seen === "token_refused" || asked?.status === 401) return await this.#refused(held.version), "unconnected";
    if (typeof seen === "string") return seen === "unknown" ? "unknown" : "no";
    if (seen.claims) return "no";
    // On whose word it is done is said to the chat: by the name the account bears now, as GitHub says to their own
    // token, and only if it is the account this authorisation is of (by its number). A name kept from when they
    // authorised may be another's by now.
    if (!asked) return "unknown";
    const me = asked.ok ? ((await asked.json().catch(() => null)) as { id?: unknown; login?: unknown } | null) : null;
    if (!me || me.id !== held.account || typeof me.login !== "string" || !/^[A-Za-z0-9-]{1,39}$/.test(me.login)) return "unknown";
    // As it stands now, once everything has been asked: taken away or replaced meanwhile, what GitHub said is of an authorisation that is no longer the one held.
    if ((await this.#load())?.grant?.version !== held.version) return "unknown";
    return { repo_id: seen.repo_id, ...(seen.installation ? { installation: seen.installation } : {}), login: me.login };
  }

  /**
   * An issue or comment kept from before everything was put before the person (asked, with no
   * confirmation at all, never sent): it is put before them now, as anything is, under a
   * confirmation of its own. Anything else is left as it is.
   */
  async confirmKept(call: string, place: { session: string; where: "private" | "chat"; name: string }): Promise<Op | undefined> {
    const op = await this.op(call);
    const stored = await this.#load();
    // (Also one confirmed on a card from before cards said as whom and to whom: that confirmation is not taken. Those
    // cards showed no account; every card since does.)
    const before = op?.confirm?.state === "approved" && op.confirm.preview === undefined;
    if (!op || !stored || op.stage !== "asked" || (op.confirm && !before)) return op;
    const now = Date.now();
    const confirm: Confirm = { id: random(24), approve: random(32), cancel: random(32), state: "shown", expires_at: Math.min(now + CONFIRM_TTL_MS, op.deadline), name: place.name, session: place.session, where: place.where, ...(stored.grant ? { account: stored.grant.account, login: stored.grant.login } : {}) };
    const next: Op = { ...op, confirm };
    await this.ctx.storage.put(`op:${call}`, next);
    return next;
  }

  /** Starts a confirmation's time from now, where nothing has been put before the person under it yet: its time is for confirming, not for authorising first. */
  async confirmFrom(call: string): Promise<Op | undefined> {
    const op = await this.op(call);
    if (!op?.confirm || op.stage !== "asked" || op.confirm.state !== "shown" || op.confirm.preview) return op;
    const next: Op = { ...op, confirm: { ...op.confirm, expires_at: Math.min(Date.now() + CONFIRM_TTL_MS, op.deadline) } };
    await this.ctx.storage.put(`op:${call}`, next);
    return next;
  }

  /** For the operator: whether there is a grant and for which account. Never a token, nor what was asked. */
  async status(): Promise<{ authorised: boolean; account?: number; login?: string; pending: number; issues: Record<string, number> }> {
    const stored = await this.#load();
    const issues: Record<string, number> = {};
    for (const each of (await this.ctx.storage.list<Op>({ prefix: "op:" })).values()) issues[each.stage] = (issues[each.stage] ?? 0) + 1;
    return { authorised: Boolean(stored?.grant && this.#usable(stored.grant)), ...(stored?.grant ? { account: stored.grant.account, login: stored.grant.login } : {}), pending: stored?.pending.filter((each) => !each.state && each.expires_at > Date.now()).length ?? 0, issues };
  }

  async op(call: string): Promise<Op | undefined> {
    return this.ctx.storage.get<Op>(`op:${call}`);
  }

  /** Keeps an issue as it is first asked for. Asked for again by the same call, it is the one kept, as it was kept. */
  /**
   * `place`: the conversation within the Brain it is asked in. `confirm`: the person did not name
   * the repository whole themselves, so the issue is kept to be put before them first (see
   * Confirm) and is not sent until they have confirmed it. "same": exactly this (repository,
   * title, body) is before them already, asked for in the same conversation, and stays as it is.
   *
   * A new issue asked for in a conversation takes the place of every one still before the person
   * to confirm there: whatever of those they press afterwards creates nothing. A draft put right,
   * another repository, the same thing asked again with its repository named whole: none of them
   * is ever sent on a confirmation given to, or still open for, an earlier one.
   */
  async begin(who: Who, call: string, what: Pick<Op, "repo" | "repo_id" | "private" | "title" | "body"> & Pick<Op, "kind" | "number" | "target">, brain: string, until?: number, place?: { session: string; run?: string; where: "private" | "chat"; confirm?: { name: string; raw?: string } }): Promise<Op | "full" | { same: string }> {
    const stored = (await this.#load()) ?? { who, generation: 1, pending: [] };
    if (!same(stored.who, who)) throw new Error("this record belongs to someone else");
    const before = await this.op(call);
    if (before) return before;
    const now = Date.now();
    const kept = [...(await this.ctx.storage.list<Op>({ prefix: "op:" })).entries()].sort(([, a], [, b]) => a.created_at - b.created_at);
    if (place) {
      // (Also one they have confirmed that is not sent yet, as it waits for them to authorise: what they ask for now is what they want.)
      // Of the same kind and, for a comment, on the same one: an issue does not take a comment's place, nor a comment on one another's.
      const pending = kept.filter(([, each]) => each.stage === "asked" && (each.confirm?.state === "shown" || each.confirm?.state === "approved") && each.brain === brain && each.confirm.session === place.session && sameKind(each, what));
      // (Exactly this, already before them, is that one, whichever run asked for it. Others asked for in this same run are
      // so many things; those of an earlier run are what this takes the place of.)
      const open = pending.filter(([, each]) => place.run === undefined || each.confirm!.run !== place.run);
      // (Which confirmation that is, is said with it: whoever asks knows whether anything of theirs waits on it.)
      const shown = place.confirm && pending.find(([, each]) => each.confirm!.state === "shown" && each.confirm!.expires_at > now && each.generation === stored.generation && each.repo_id === what.repo_id && each.title === what.title && each.body === what.body);
      if (shown) return { same: shown[1].confirm!.id };
      for (const [key, each] of open) {
        const over: Op = { ...each, stage: "failed", why: "superseded", confirm: { ...each.confirm!, state: "superseded", decided_at: now } };
        void this.ctx.storage.put(key, over);
        kept[kept.findIndex(([at]) => at === key)][1] = over;
      }
      // Whatever waits on one of those is told, so that it ends now and its card is shown as over. (It ends by itself at its time otherwise.)
      if (open.length > 0) this.ctx.waitUntil(this.#confirmReported(stored.who, brain, `superseded:${call}`).catch(() => undefined));
    }
    // One is dropped only once nothing can ask about it again.
    for (let over = kept.length - MAX_OPS + 1; over > 0; over--) {
      const oldest = kept.findIndex(([, each]) => now >= each.deadline + KEPT_AFTER_MS);
      if (oldest < 0) return "full";
      void this.ctx.storage.delete(kept.splice(oldest, 1)[0][0]);
    }
    // (`until`: a time it was already to be done by when it was asked, which asking does not put off.)
    const deadline = Math.min(now + LIMIT_MS, until ?? Infinity);
    const confirm: Confirm | undefined = place?.confirm ? { id: random(24), approve: random(32), cancel: random(32), state: "shown", expires_at: Math.min(now + CONFIRM_TTL_MS, deadline), name: place.confirm.name, session: place.session, ...(place.run ? { run: place.run } : {}), where: place.where, ...(place.confirm.raw !== undefined ? { raw: place.confirm.raw } : {}), ...(stored.grant ? { account: stored.grant.account, login: stored.grant.login } : {}) } : undefined;
    const op: Op = { ...what, stage: "asked", created_at: now, deadline, generation: stored.generation, brain, ...(confirm ? { confirm } : {}) };
    void this.ctx.storage.put("grant", stored);
    void this.ctx.storage.put(`op:${call}`, op);
    return op;
  }

  /**
   * The person asks, in a conversation, for an issue that is another than one still before them
   * to confirm there (or confirmed and not yet sent): that earlier one is over, from this moment.
   * Asked before anything is found out about the new one, so that it holds however the new one
   * fares: a repository that is not the tenant's or not there, a draft too long to show, a title
   * that will not do, a wait on something outside. What they pressed, or may yet press, was for
   * what they have since turned from, and is never sent on.
   *
   * Only theirs (this object is one person's), only what was asked in that same conversation, and
   * only where what is asked now is another thing: the same repository, title and body asked
   * again leaves it as it is. One being sent, or sent, is not touched. Says how many it ended.
   */
  async retire(who: Who, call: string, brain: string, session: string, run: string | undefined, draft: { repo: string; title: string; raw: string; kind?: "comment"; number?: number }): Promise<number> {
    const stored = await this.#load();
    if (!stored || !same(stored.who, who)) return 0;
    const now = Date.now();
    const open = [...(await this.ctx.storage.list<Op>({ prefix: "op:" })).entries()].filter(
      ([key, each]) =>
        key !== `op:${call}` &&
        sameKind(each, draft) &&
        each.stage === "asked" &&
        (each.confirm?.state === "shown" || each.confirm?.state === "approved") &&
        each.brain === brain &&
        each.confirm.session === session &&
        (run === undefined || each.confirm.run !== run) &&
        !(each.repo === draft.repo && each.title === draft.title && (each.confirm.raw ?? each.body) === draft.raw),
    );
    for (const [key, each] of open) void this.ctx.storage.put(key, { ...each, stage: "failed", why: "superseded", confirm: { ...each.confirm!, state: "superseded", decided_at: now } } satisfies Op);
    if (open.length > 0) this.ctx.waitUntil(this.#confirmReported(stored.who, brain, `superseded:${call}`).catch(() => undefined));
    return open.length;
  }

  /** The issue a confirmation is of, by one of the three words made for it; nothing for any other word. */
  async #confirming(by: "id" | "press", word: string): Promise<{ key: string; op: Op & { confirm: Confirm } } | undefined> {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(word)) return undefined;
    for (const [key, op] of await this.ctx.storage.list<Op>({ prefix: "op:" })) {
      if (op.confirm && (by === "id" ? op.confirm.id === word : op.confirm.approve === word || op.confirm.cancel === word)) return { key, op: op as Op & { confirm: Confirm } };
    }
    return undefined;
  }

  /** Tells the conversation a confirmation was asked in that something changed for this person: every request of theirs waiting there asks again whether what it waits on holds. */
  async #confirmReported(who: Who, brain: string, event: string, through = "feishu"): Promise<void> {
    await this.env.BRAIN.getByName(brain).conditionReported(through, await grantName(who), `confirm:${event}`);
  }

  /**
   * One of a confirmation card's two buttons was pressed, by this person (whose object this is:
   * the caller found it from who the chat service says pressed, so a word pressed by anyone else
   * is looked for in their own object, where it is not). Decided here, in one step, from what is
   * kept: which issue the word is of and which button, whether it is still undecided and in time.
   * Pressed again, or twice at once, it is the same decision and nothing more is done: the issue
   * is sent, once, by the request that waits on it, under its own call. Nothing where the word is
   * none of this person's.
   *
   * "approved" / "cancelled": so decided, now (`first`) or before. "sent": cancel was pressed once
   * it had been sent, or was being; it is not taken back. Otherwise how it had ended before.
   */
  async decide(press: string, through: string): Promise<{ state: Confirm["state"] | "sent"; first: boolean } | undefined> {
    const found = await this.#confirming("press", press);
    const stored = await this.#load();
    if (!found || !stored) return undefined;
    const { key, op } = found;
    const approving = op.confirm.approve === press;
    const now = Date.now();
    const write = (state: Confirm["state"], why?: string) => {
      const next: Op = { ...op, confirm: { ...op.confirm, state, decided_at: now }, ...(why ? { stage: "failed" as const, why } : {}) };
      void this.ctx.storage.put(key, next);
      return state;
    };
    let state: Confirm["state"] | "sent";
    let first = true;
    const open = op.stage === "asked";
    if (open && op.confirm.state === "shown") {
      // Under the authorisation it was asked under, and in its time: otherwise it is over, whichever button this was.
      if (stored.generation !== op.generation || now >= op.confirm.expires_at || now >= op.deadline) state = write("expired", stored.generation !== op.generation ? "changed" : "unconfirmed");
      else state = approving ? write("approved") : write("cancelled", "cancelled");
    }
    // Confirmed, and not sent yet (it waits for them to authorise, say): cancel still takes it back.
    else if (open && op.confirm.state === "approved" && !approving) state = write("cancelled", "cancelled");
    else {
      first = false;
      state = op.confirm.state === "approved" && !approving ? "sent" : op.confirm.state;
    }
    // Whoever waits on it is told: now, and again on a press that changes nothing while it is
    // still to be sent (word of the first may have been lost). Only ever a reason to ask here again.
    if (op.brain && (first || (state === "approved" && open))) await this.#confirmReported(stored.who, op.brain, `${op.confirm.id}:${state}`, through);
    return { state, first };
  }

  /**
   * A confirmation is before nobody any more (see Connector.unshown): the request that waited on
   * it ended otherwise than by it, or its card certainly reached no one. One still undecided is
   * over from now: a press on it decides nothing, and the same issue asked for again is shown on
   * a card of its own. One decided already is left as it is.
   */
  async confirmUnshown(id: string): Promise<void> {
    const found = await this.#confirming("id", id);
    const stored = await this.#load();
    if (!found || !stored || found.op.stage !== "asked" || found.op.confirm.state !== "shown") return;
    void this.ctx.storage.put(found.key, { ...found.op, stage: "failed", why: "withdrawn", confirm: { ...found.op.confirm, state: "expired", decided_at: Date.now() } } satisfies Op);
    // Whatever still waits on it (its card never arrived) is told, and ends now.
    if (found.op.brain) await this.#confirmReported(stored.who, found.op.brain, `${id}:unshown`).catch(() => undefined);
  }

  /** Whether the person has confirmed, for the request that waits on one confirmation: since when, by this record. Over once it was cancelled, ran out, or gave way to another. */
  async confirmed(generation: number, id: string): Promise<Holds> {
    const found = await this.#confirming("id", id);
    const stored = await this.#load();
    if (!found || !stored || stored.generation !== generation || found.op.generation !== generation) return { state: "gone" };
    const { op } = found;
    if (op.confirm.state === "approved") return { state: "holds", since: op.confirm.decided_at ?? op.created_at };
    // Found, as it was to be put before them, to be something that cannot be done (see confirmCard): the request is
    // carried on all the same, so that the tool says why, in the way it says it (to the person alone where that tells
    // of a repository others may not see).
    if (op.stage === "failed" && SEEN_UNDOABLE.includes(op.why ?? "")) return { state: "holds", since: op.confirm.decided_at ?? op.created_at };
    return op.confirm.state === "shown" && op.stage === "asked" && Date.now() < op.confirm.expires_at ? { state: "not_yet" } : { state: "gone" };
  }

  /**
   * The card for one confirmation, made as it is sent: the repository, what is to be done, the
   * title and the whole of the body as they will be sent, and the two choices. Null once there is
   * nothing left to decide.
   */
  async confirmCard(id: string): Promise<Invitation | null | { later: number }> {
    // (Not to be shown yet: until when, by GitHub's word where it gave one.)
    const later = (at?: number) => ({ later: at ?? Date.now() + 15_000 });
    const found = await this.#confirming("id", id);
    const stored = await this.#load();
    if (!found || !stored) return null;
    const { op } = found;
    if (op.stage !== "asked" || op.confirm.state !== "shown" || Date.now() >= op.confirm.expires_at || stored.generation !== op.generation) return null;
    // As whom, to whom, and on what: as their own token sees it now, and kept as what they were shown. Without a token
    // (taken away since) it is over; where GitHub cannot be asked just now, it is not shown yet.
    const held = await this.#token();
    if (held === "later") return later();
    let repository: Response | undefined;
    // Ends it, for a reason found as it was to be shown: only where it is still as it was (undecided, in time, under the
    // same authorisation); anything else that has become of it meanwhile stands.
    const over = async (reason: string) => {
      const latest = (await this.#confirming("id", id))?.op;
      const now = await this.#load();
      if (!latest || latest.stage !== "asked" || latest.confirm.state !== "shown" || now?.generation !== op.generation) return null;
      await this.ctx.storage.put(found.key, { ...latest, stage: "failed", why: reason, confirm: { ...latest.confirm, state: "expired", decided_at: Date.now() } } satisfies Op);
      if (op.brain) await this.#confirmReported(stored.who, op.brain, `${id}:${reason}`).catch(() => undefined);
      return null;
    };
    // No token any more (taken away, or run out with nothing to renew it): over, and the request is told.
    if (!held) return over("revoked");
    try {
      repository = await github(held.token, `/repos/${op.repo}`);
    } catch {
      return later();
    }
    // GitHub no longer takes their token (they took the authorisation away there): it is over, as wherever else that is found out.
    if (repository.status === 401) return await this.#refused(held.version), over("revoked");
    const held_off = await limited(repository);
    if (held_off) return later(held_off);
    if (repository.status === 404 || repository.status === 403) return over("no_access");
    if (repository.status >= 300 && repository.status < 400) return over("moved");
    const seen = repository.ok ? ((await repository.json().catch(() => null)) as { id?: unknown; private?: unknown } | null) : null;
    if (!seen || typeof seen.private !== "boolean") return later();
    if (seen.id !== op.repo_id) return over("moved");
    let target: { title: string; url: string; pull: boolean } | undefined;
    if (op.kind === "comment") {
      let at: Response;
      try {
        at = await github(held.token, `/repos/${op.repo}/issues/${op.number}`);
      } catch {
        return later();
      }
      if (at.status === 401) return await this.#refused(held.version), over("revoked");
      // (As where it is sent: not there, gone, or moved elsewhere, it is not this one; there and not theirs to see, they may not comment.)
      if (at.status === 404 || at.status === 410 || (at.status >= 300 && at.status < 400)) return over("no_target");
      const off = await limited(at);
      if (off) return later(off);
      if (at.status === 403) return over("no_comment");
      const it = at.ok ? ((await at.json().catch(() => null)) as { title?: unknown; html_url?: unknown; pull_request?: unknown } | null) : null;
      if (!it || typeof it.title !== "string" || typeof it.html_url !== "string") return later();
      target = { title: it.title, url: it.html_url, pull: it.pull_request != null };
    }
    // Asked for where several people talk: what it shows may have been made of what only those there could see. It is
    // shown only to someone who is still there, asked each time it is to be sent (a sending tried again, or sent to them
    // directly instead, is asked about again). Not there: it is over, and nothing is done. Not known just now: not shown
    // yet, and tried again later.
    if (op.confirm.where === "chat") {
      const chat = op.brain?.split(":").slice(2).join(":");
      const there = chat ? await personInChat(this.env, stored.who.chat_app_id, chat, stored.who.open_id) : "unknown";
      // (Not shown yet: said as that, so that it is tried again, and not taken for something that may have arrived. Said,
      // not thrown: what is thrown here reaches whoever asked as an error of no particular kind.)
      if (there === "unknown") return later();
      if (!there) return over("left");
    }
    // Looked at again now that everything was asked: decided, replaced or run out meanwhile, it is not shown.
    const latest = (await this.#confirming("id", id))?.op;
    const now = await this.#load();
    if (!latest || latest.stage !== "asked" || latest.confirm.state !== "shown" || Date.now() >= latest.confirm.expires_at) return null;
    if (now?.generation !== op.generation || now.grant?.version !== held.version) return null;
    // One card, one preview: once it has been put together for sending, the same buttons never stand for anything else.
    // Sent again (its first sending may or may not have arrived), it is the same preview or none: where what it would
    // show now differs (another account, another audience, another title), it is over and is to be asked for again.
    const preview = { account: held.account, login: held.login, private: seen.private, ...(target ? { target } : {}) };
    if (latest.confirm.preview && JSON.stringify(latest.confirm.preview) !== JSON.stringify(preview)) return over("changed_since_shown");
    // Kept as what they were shown: it is sent as that account, to no wider audience, on that one, or not at all.
    const shown: Op = { ...latest, private: seen.private, ...(target ? { target } : {}), confirm: { ...latest.confirm, account: held.account, login: held.login, preview } };
    await this.ctx.storage.put(found.key, shown);
    op.private = seen.private;
    if (target) op.target = target;
    op.confirm.login = held.login;
    // (Read as GitHub reads it: not in code; in a quotation it still notifies.)
    const names = new Set<string>();
    prose(op.body, (passage) => passage.replace(MENTION, (match, span, name) => (span ? match : (names.add(String(name).toLowerCase()), match))));
    const mentions = [...names].map((each) => `@${each}`);
    const comment = op.kind === "comment";
    return {
      title: comment ? "确认在 GitHub 上发表评论" : "确认在 GitHub 上建 issue",
      text: `我准备以你的名义${comment ? "发表下面这条评论" : "在下面这个仓库新建一个 issue"}。请核对${comment ? "仓库、评论的对象和正文" : "仓库、标题和正文"}。只有你在这张卡片上点「确认」才会提交；在聊天里回复文字不算确认。`,
      parts: comment
        ? [
            { label: "仓库", text: op.confirm.name },
            { label: "谁能看到", text: op.private ? "能看到这个仓库的人（仓库不公开）" : "任何人（仓库是公开的）" },
            { label: "操作", text: `发表评论（以你自己的 GitHub 账号 @${op.confirm.login}）` },
            { label: "评论在", text: op.target ? `${(op.target as { pull?: boolean }).pull ? "Pull request" : "Issue"} #${op.number}《${op.target.title}》  ${op.target.url}` : `#${op.number}  https://github.com/${op.confirm.name}/issues/${op.number}` },
            { label: "正文", text: op.body },
            ...(mentions.length > 0 ? [{ label: "会通知", text: mentions.join(" ") }] : []),
          ]
        : [
            { label: "仓库", text: op.confirm.name },
            { label: "谁能看到", text: op.private ? "能看到这个仓库的人（仓库不公开）" : "任何人（仓库是公开的）" },
            { label: "操作", text: `新建 issue（以你自己的 GitHub 账号 @${op.confirm.login}）` },
            { label: "标题", text: op.title },
            { label: "正文", text: op.body === "" ? "（没有正文）" : op.body },
            ...(mentions.length > 0 ? [{ label: "会通知", text: mentions.join(" ") }] : []),
          ],
      choices: [
        { label: comment ? "确认发表" : "确认创建", press: op.confirm.approve, kind: "go" },
        { label: "取消", press: op.confirm.cancel, kind: "stop" },
      ],
      note: `这张卡片只有你能看到，${Math.round(CONFIRM_TTL_MS / 60_000)} 分钟内有效。提交的内容就是上面的${comment ? "正文" : "标题和正文"}，末尾另附一行页面上不显示的标记，用来避免重复提交。${op.confirm.where === "chat" ? "结果会回到你提出请求的地方，大家都能看到。" : "结果会发在你和我的这个私聊里。"}要改仓库或内容，请点取消后重新告诉我。`,
    };
  }

  /** How a confirmation that is over ended, in fixed words, for where its card is shown. */
  async confirmEnded(id: string): Promise<Ended | undefined> {
    const found = await this.#confirming("id", id);
    if (!found) return { title: "确认卡片已失效", text: "没有提交任何内容。需要的话请重新提出。", tone: "off" };
    const state = found.op.confirm.state;
    if (state === "approved") return { title: "已确认", text: "不需要再操作。结果会回到你提出请求的地方。", tone: "done" };
    if (state === "cancelled") return { title: "已取消", text: "没有提交任何内容。", tone: "off" };
    return { title: "确认卡片已失效", text: "没有提交任何内容。需要的话请重新提出。", tone: "off" };
  }

  /**
   * Creates the issue of one call, once: as the person, in the repository it was asked for, with
   * the title and body it was kept with. Asked again while that is under way, it is the same
   * sending. "unauthorised": there is no token to act with (any more); nothing was created.
   * "later": whether there is one cannot be told just now; nothing was created, and it can be asked again.
   */
  post(call: string): Promise<Op | "unauthorised" | "later" | "held" | undefined> {
    const under = this.#posting.get(call);
    if (under) return under;
    const going = this.#post(call).finally(() => this.#posting.delete(call));
    this.#posting.set(call, going);
    return going;
  }

  async #post(call: string): Promise<Op | "unauthorised" | "later" | "held" | undefined> {
    const op = await this.op(call);
    if (!op || op.stage === "posted" || op.stage === "failed") return op;
    const end = async (stage: Op["stage"], more: Partial<Op> = {}) => {
      const now: Op = { ...op, ...more, stage };
      await this.ctx.storage.put(`op:${call}`, now);
      return now;
    };
    // Nothing is sent that the person has not confirmed, whoever asks. One kept from before every one was put before
    // them (with no confirmation at all) is not sent either: it is over, and they can ask again. (One that was
    // being sent, or may have been, is looked for below as ever: never sent again.)
    // (Approved on a card that showed what would be done: one approved on a card from before is asked again first, see confirmKept.)
    if (op.stage === "asked" && (op.confirm?.state !== "approved" || op.confirm.preview === undefined)) return op.confirm ? undefined : end("failed", { why: "unconfirmed" });
    const stands = async () => (await this.#load())?.generation === op.generation;
    const comment = op.kind === "comment";
    const mark = await markOf(this.ctx.id.toString(), call, op.kind);
    const looked = async (held: Acting) => {
      const found = comment ? await this.#findComment(held, op, mark) : await this.#find(held, op, mark);
      return found ? end("posted", comment ? { comment: found as Op["comment"] } : { issue: found as Op["issue"] }) : end("lost");
    };
    // It was being sent once already (this instance was interrupted): it may be there.
    // Or it was left as not known: looked for again, and never sent again. Not found is still not known.
    if (op.stage === "posting" || op.stage === "lost") {
      const held = await this.#token();
      return held && held !== "later" && (op.account === undefined || op.account === held.account) ? looked(held) : end("lost");
    }
    if (!(await stands())) return end("failed", { why: "changed" });
    if (Date.now() >= op.deadline) return end("failed", { why: "late" });
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    // The name still means the repository it was asked for, and the person can see it.
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${op.repo}`);
    } catch {
      return end("failed", { why: "unreachable" });
    }
    if (seen.status === 401) return await this.#refused(held.version), "unauthorised";
    const repository = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown } | null) : null;
    if (!repository) return end("failed", { why: seen.status === 404 || seen.status === 403 ? "no_access" : seen.status >= 300 && seen.status < 400 ? "moved" : "unreachable" });
    if (repository.id !== op.repo_id) return end("failed", { why: "moved" });
    // As it was put before them: as the account they were shown (where one was), and to no wider audience (a repository
    // that was not public then is not public now). Otherwise it is to be put before them again.
    if (op.confirm?.account !== undefined && op.confirm.account !== held.account) return end("failed", { why: "changed" });
    if (op.private && (repository as { private?: unknown }).private === false) return end("failed", { why: "audience" });
    // What is commented on: that it is there, and what it is called, as the person themselves can
    // see it. Asked with their token and only now, so that nothing of a repository is told to
    // someone before they have shown they can read it.
    if (comment) {
      let at: Response;
      try {
        at = await github(held.token, `/repos/${op.repo}/issues/${op.number}`);
      } catch {
        return end("failed", { why: "unreachable" });
      }
      if (at.status === 401) return await this.#refused(held.version), "unauthorised";
      // Not there, gone, or answered with somewhere else (moved to another repository): not this one to comment on.
      if (at.status === 404 || at.status === 410 || (at.status >= 300 && at.status < 400)) return end("failed", { why: "no_target" });
      // There, and not theirs to see (the organisation asks for a sign-in the token has not had, say).
      if (at.status === 403) return end("failed", { why: "no_comment" });
      const it = at.ok ? ((await at.json().catch(() => null)) as { title?: unknown; html_url?: unknown } | null) : null;
      if (!it || typeof it.title !== "string" || typeof it.html_url !== "string") return end("failed", { why: "unreachable" });
      op.target = { title: it.title, url: it.html_url };
    }
    // The last thing before the send: what it was asked under still stands, and its time is not up.
    if (!(await stands())) return end("failed", { why: "changed" });
    if (Date.now() >= op.deadline) return end("failed", { why: "late" });
    // And it is still wanted, asked of where it was asked for, now: what was to follow some work
    // may have been taken back, or the person may have said something since that has not been
    // taken up. Where it lets this go it writes that down in the same step, and from then on
    // whoever takes it back is told it was too late: the one record both go by is there.
    if (op.brain) {
      let say: "go" | "held" | "withdrawn";
      try {
        say = await this.env.BRAIN.getByName(op.brain).aboutToSend(call);
      } catch {
        return end("failed", { why: "unreachable" });
      }
      if (say === "withdrawn") return end("failed", { why: "withdrawn" });
      // Put off: it is kept as it was asked, to be sent when it is asked for again.
      if (say === "held") return "held";
      // That took a moment: what it was asked under still stands, and its time is not up.
      if (!(await stands())) return end("failed", { why: "changed" });
      if (Date.now() >= op.deadline) return end("failed", { why: "late" });
    }
    // One the person confirmed is sent only while that still stands, as it is kept at this very
    // step (they may have pressed cancel while the checks above were made): read, and written as
    // being sent, with nothing waited for between. From here on a cancel is told it was too late.
    if (op.confirm) {
      const last = await this.op(call);
      if (!last || last.stage !== "asked" || last.confirm?.state !== "approved") return last;
    }
    // As which account: what is looked for later is this account's and no other's.
    op.account = held.account;
    await this.ctx.storage.put(`op:${call}`, { ...op, stage: "posting" } satisfies Op);
    let sent: Response | undefined;
    try {
      const text = `${op.body}\n\n${mark}`.trim();
      sent = await github(held.token, comment ? `/repos/${op.repo}/issues/${op.number}/comments` : `/repos/${op.repo}/issues`, { method: "POST", body: JSON.stringify(comment ? { body: text } : { title: op.title, body: text }) });
    } catch {
      // No answer: it may have been taken.
    }
    if (sent?.status === 201) {
      const made = (await sent.json().catch(() => null)) as { number?: unknown; id?: unknown; html_url?: unknown } | null;
      if (made && typeof made.html_url === "string") {
        if (comment && typeof made.id === "number") return end("posted", { comment: { id: made.id, url: made.html_url } });
        if (!comment && typeof made.number === "number") return end("posted", { issue: { number: made.number, url: made.html_url } });
      }
    }
    // Turned away outright: nothing was created.
    if (sent?.status === 401) return await this.#refused(held.version), await end("asked"), "unauthorised";
    if (sent && [403, 404, 410, 422].includes(sent.status)) {
      const why = comment ? (sent.status === 404 || sent.status === 410 ? "no_target" : sent.status === 422 ? "not_accepted" : "no_comment") : sent.status === 410 ? "issues_off" : sent.status === 422 ? "not_accepted" : "no_access";
      return end("failed", { why });
    }
    // Anything else is not an answer about whether it was created: looked for, once, by its mark.
    return looked(held);
  }

  /**
   * The comment of one call, if it is there: on that issue, by this person, carrying that call's
   * mark. The comments of an issue come oldest first and cannot be asked for by who wrote them, so
   * they are gone through from when this was asked, a bounded number of pages; nothing where it is
   * not found in those, or could not be looked for.
   */
  async #findComment(held: Acting, op: Op, mark: string): Promise<Op["comment"] | undefined> {
    try {
      for (let page = 1; page <= FIND_PAGES; page++) {
        const listed = await github(held.token, `/repos/${op.repo}/issues/${op.number}/comments?${new URLSearchParams({ since: new Date(op.created_at - 60_000).toISOString(), per_page: "100", page: String(page) })}`);
        if (!listed.ok) return undefined;
        const comments = (await listed.json()) as { id?: unknown; html_url?: unknown; body?: unknown; user?: { id?: unknown } }[];
        if (!Array.isArray(comments)) return undefined;
        const found = comments.find((each) => each.user?.id === held.account && typeof each.body === "string" && each.body.trimEnd().endsWith(mark));
        if (found) return typeof found.id === "number" && typeof found.html_url === "string" ? { id: found.id, url: found.html_url } : undefined;
        if (comments.length < 100) return undefined;
      }
    } catch {
      // Not looked for.
    }
    return undefined;
  }

  /** The issue of one call, if it is there: in that repository, by this person, carrying that call's mark. Nothing where it is not found, or could not be looked for. */
  async #find(held: Acting, op: Op, mark: string): Promise<Op["issue"] | undefined> {
    try {
      const listed = await github(held.token, `/repos/${op.repo}/issues?${new URLSearchParams({ creator: held.login, state: "all", since: new Date(op.created_at - 60_000).toISOString(), per_page: "100" })}`);
      if (!listed.ok) return undefined;
      const issues = (await listed.json()) as { number?: unknown; html_url?: unknown; body?: unknown; user?: { id?: unknown }; pull_request?: unknown; repository_url?: unknown }[];
      // (Also by the mark as it was written before it began as the agent's own marks do: an issue sent under that one is the same issue.)
      const marks = [mark, mark.replace("always-on-agent:", "")];
      const found = (Array.isArray(issues) ? issues : []).find((each) => !each.pull_request && each.user?.id === held.account && typeof each.body === "string" && marks.some((one) => (each.body as string).trimEnd().endsWith(one)));
      return found && typeof found.number === "number" && typeof found.html_url === "string" ? { number: found.number, url: found.html_url } : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * The token to act with now, and whose it is. Renewed first where it has run out and can be:
   * one renewal at a time, since GitHub takes what renews a token once only. "later": it could not
   * be renewed just now, and what is held is kept.
   */
  async #token(): Promise<Acting | "later" | undefined> {
    const grant = (await this.#load())?.grant;
    if (!grant) return undefined;
    try {
      // (Still good by itself, as against only renewable.)
      if (grant.expires_at - EXPIRY_MARGIN_MS > Date.now()) return { token: await open(await this.#key(), grant.access, grant.version), version: grant.version, account: grant.account, login: grant.login };
    } catch {
      return undefined;
    }
    // Run out, with nothing left to renew it by: it will not come back, and what was lent it is stopped.
    if (!grant.refresh || (grant.refresh_expires_at ?? 0) <= Date.now()) return await this.#withdraw((now) => now?.grant?.version === grant.version), undefined;
    this.#renewing ??= this.#renew(grant.version).finally(() => (this.#renewing = undefined));
    return this.#renewing;
  }

  async #renew(version: string): Promise<Acting | "later" | undefined> {
    const stored = await this.#load();
    const grant = stored?.grant;
    if (!stored || !grant?.refresh || grant.version !== version || !this.env.GITHUB_CLIENT_ID || !this.env.GITHUB_CLIENT_SECRET) return undefined;
    const key = await this.#key();
    const client = { id: this.env.GITHUB_CLIENT_ID, secret: this.env.GITHUB_CLIENT_SECRET };
    const issued = await (async (): Promise<(Partial<Issued> & { error?: unknown }) | null> => {
      const response = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: client.id, client_secret: client.secret, grant_type: "refresh_token", refresh_token: await open(key, grant.refresh!, grant.version) }), signal: AbortSignal.timeout(20_000) });
      return response.ok ? response.json() : null;
    })().catch(() => null);
    const renewed = issued && typeof issued.access_token === "string" && issued.access_token !== "" ? (issued as Issued) : undefined;
    // Only GitHub saying that what was held is no good ends it. Anything else is no answer about that: it is kept.
    if (!renewed && issued?.error !== "bad_refresh_token") return "later";
    // Everything that takes time is done first; then the record is read and written in one step,
    // as it stands then: a grant taken away, or replaced, meanwhile is not written over.
    const next = random(16);
    const sealed = renewed ? { access: await seal(key, renewed.access_token, next), refresh: renewed.refresh_token ? await seal(key, renewed.refresh_token, next) : undefined } : undefined;
    const still = (now: Stored | undefined): now is Stored & { grant: NonNullable<Stored["grant"]> } => now?.grant !== undefined && now.grant.version === version && now.generation === stored.generation;
    if (!renewed || !sealed) {
      await this.#withdraw((now) => {
        if (!still(now)) return false;
        delete (now as Stored).grant;
        void this.ctx.storage.put("grant", now);
        return true;
      });
      return undefined;
    }
    const after = await this.#load();
    if (!still(after)) return undefined;
    after.grant = { ...after.grant, ...sealed, version: next, ...tokensOf(renewed, Date.now()) };
    void this.ctx.storage.put("grant", after);
    return { token: renewed.access_token, version: next, account: after.grant.account, login: after.grant.login };
  }

  /** Forgets a token GitHub turned away, if it is still the one held. */
  async #refused(version: string): Promise<void> {
    await this.#withdraw((stored) => {
      if (!stored || stored.grant?.version !== version) return false;
      delete stored.grant;
      void this.ctx.storage.put("grant", stored);
      return true;
    });
  }

  /**
   * Whether this person, with their own token, can see a repository now, and that it is the one
   * meant (by GitHub's number for it). Where they can: under which authorisation, for a record of
   * something lent on the strength of it. The token stays here.
   */
  async sees(repo: string, repoId: number): Promise<{ account: number; generation: number; mark: string } | "unauthorised" | "later" | "no_access" | "unreachable"> {
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    let seen: Response;
    try {
      seen = await github(held.token, `/repos/${repo}`);
    } catch {
      return "unreachable";
    }
    if (seen.status === 401) return await this.#refused(held.version), "unauthorised";
    // Held off by GitHub's rate limit: not a no, only not known just now.
    if (await limited(seen)) return "unreachable";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown } | null) : null;
    if (!found) return seen.status === 404 || seen.status === 403 || (seen.status >= 300 && seen.status < 400) ? "no_access" : "unreachable";
    if (found.id !== repoId) return "no_access";
    // As it stands now: taken away, or replaced, while GitHub was asked, it is not this one any more.
    const stored = await this.#load();
    if (!stored?.grant || stored.grant.version !== held.version) return "later";
    // (One given before each giving had a mark gets its own now, once.)
    if (!stored.grant.mark) {
      stored.grant.mark = random(16);
      await this.ctx.storage.put("grant", stored);
    }
    return { account: stored.grant.account, generation: stored.generation, mark: stored.grant.mark };
  }

  /**
   * Reads, as the person, one thing of one repository (see github-read.ts): the paths are made here from what is
   * asked, of that repository alone, after GitHub has said the name is still the repository of that number. Said
   * with it: the giving of the authorisation it was read under, to tie what was read to (see readHolds).
   */
  async read(repo: string, repoId: number, asked: ReadAsked): Promise<{ answers: { status: number; body: unknown }[]; account: number; generation: number; mark: string } | "unauthorised" | "later" | "no_access" | "unreachable"> {
    const sees = await this.sees(repo, repoId);
    if (typeof sees !== "object") return sees;
    const held = await this.#token();
    if (!held || held === "later") return held ?? "unauthorised";
    const answers: { status: number; body: unknown }[] = [];
    for (const path of readPaths(repo, asked, { person: true })) {
      let answer: Response;
      try {
        answer = await github(held.token, path);
      } catch {
        return "unreachable";
      }
      if (answer.status === 401) return await this.#refused(held.version), "unauthorised";
      answers.push({ status: answer.status, body: await answer.json().catch(() => null) });
    }
    // Read under the giving it was asked under: one taken away or replaced meanwhile, and nothing of it is given back.
    const stored = await this.#load();
    if (!stored?.grant || stored.grant.version !== held.version || stored.grant.account !== sees.account || stored.generation !== sees.generation) return "later";
    return { answers, ...sees };
  }

  /** Whose this record is: for asking, of something read as them where several people talk, whether they are still there. */
  async whose(): Promise<Who | undefined> {
    return (await this.#load())?.who;
  }

  /**
   * The person's token, for one request of a piece of work it was lent to: only while the
   * authorisation it was lent under is the one that stands (the same giving of it, by the same
   * account; a token renewed meanwhile is still that one, one authorised anew is not). Which work
   * was lent it is noted before it is handed out, so that the work can be stopped when the
   * authorisation goes. Never kept by whoever asks: asked for again each time.
   */
  async lendToken(of: { generation: number; mark: string; account: number; task: string }): Promise<string | undefined> {
    if (!of.task || !(await this.#standsNow(of))) return undefined;
    const key = `lent:${of.task}`;
    if ((await this.ctx.storage.get(key)) === undefined) {
      const kept = [...(await this.ctx.storage.list<number>({ prefix: "lent:" })).keys()];
      // Full: room is made only of work that says itself that it is over, and that has answered
      // that what it read is discarded (see `revoked`: of work that has ended, only that is done).
      // Work still under way is never dropped from the list.
      if (kept.length >= MAX_LENT) {
        const done = async (id: string) => {
          const work = this.env.TASKS.getByName(id);
          if (await work.isActive()) return false;
          await work.revoked();
          return true;
        };
        const over = await Promise.all(kept.map((each) => done(each.slice("lent:".length)).catch(() => false)));
        const gone = kept.filter((_each, at) => over[at]);
        if (gone.length === 0) return undefined;
        for (const each of gone) void this.ctx.storage.delete(each);
        // (Asking took time: only under the authorisation as it stands now.)
      }
      // (Noted only under the authorisation as it stands at this very step.)
      if (!this.#stands(await this.#load(), of)) return undefined;
      await this.ctx.storage.put(key, Date.now());
    }
    const held = await this.#token();
    if (!held || held === "later") return undefined;
    // Renewing takes time: taken away meanwhile, nothing is handed out. And the work is still noted as lent it.
    return this.#stands(await this.#load(), of) && (await this.ctx.storage.get(key)) !== undefined ? held.token : undefined;
  }

  /** Whether the authorisation something was lent under is the one that stands now. */
  async holds(of: { generation: number; mark: string; account: number }): Promise<boolean> {
    return this.#standsNow(of);
  }

  /**
   * The same, for whoever asks on behalf of something lent: where it is seen here that this very
   * giving of the authorisation has run out with nothing to renew it by, what was lent it is
   * stopped (once: there is nothing left on the list after). An asker under another giving is
   * only turned away: what is lent under the one that stands now is not touched.
   */
  async #standsNow(of: { generation: number; mark: string; account: number }): Promise<boolean> {
    const stored = await this.#load();
    if (this.#stands(stored, of)) return true;
    if (this.#same(stored, of)) await this.#withdraw((now) => this.#same(now, of) && !this.#usable(now!.grant!));
    return false;
  }

  /** Whether what is held is the giving of the authorisation that something was lent under, whether or not it is still good. */
  #same(stored: Stored | undefined, of: { generation: number; mark: string; account: number }): boolean {
    return stored !== undefined && stored.generation === of.generation && stored.grant !== undefined && stored.grant.mark === of.mark && of.mark !== "" && stored.grant.account === of.account;
  }

  #stands(stored: Stored | undefined, of: { generation: number; mark: string; account: number }): boolean {
    // (One that has run out with nothing to renew it by does not stand either.)
    return this.#same(stored, of) && this.#usable(stored!.grant!);
  }

  /**
   * The authorisation is gone: every piece of work that was lent it is to be stopped, and is until
   * it has been. `write` is handed the record as it stands, read together with the list of what
   * was lent: it says whether it is (still) so, and writes what records that it is gone. From that
   * reading on nothing is waited for: the record is never written from an earlier reading of it,
   * and it and the list of what is to be stopped are kept together or not at all.
   */
  async #withdraw(write: (stored: Stored | undefined) => boolean): Promise<boolean> {
    const [stored, lent] = await Promise.all([this.#load(), this.ctx.storage.list<number>({ prefix: "lent:" })]);
    if (!write(stored)) return false;
    for (const [key, at] of lent) {
      void this.ctx.storage.put(`stop:${key.slice("lent:".length)}`, at);
      void this.ctx.storage.delete(key);
    }
    if (lent.size > 0) void this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  /** Stops each piece of work that is to be stopped. Says whether any could not be told. */
  async #halt(): Promise<boolean> {
    let left = false;
    for (const key of (await this.ctx.storage.list<number>({ prefix: "stop:" })).keys()) {
      try {
        // Kept until the work itself has answered: work whose record is gone answers too, that there is nothing to stop.
        await this.env.TASKS.getByName(key.slice("stop:".length)).revoked();
        await this.ctx.storage.delete(key);
      } catch {
        left = true;
      }
    }
    return left;
  }

  /** Whether there is something to act with: a token still good, or one that can be renewed. */
  #usable(grant: NonNullable<Stored["grant"]>): boolean {
    return grant.expires_at - EXPIRY_MARGIN_MS > Date.now() || (grant.refresh !== undefined && (grant.refresh_expires_at ?? 0) - EXPIRY_MARGIN_MS > Date.now());
  }

  /** Word owed of a change: to each conversation an invitation that still has time came from. */
  #owed(stored: Stored, event: string): NonNullable<Stored["owed"]> {
    const now = Date.now();
    return { event, attempts: 0, to: [...new Set(stored.pending.filter((each) => each.expires_at + INVITATION_KEPT_MS > now).map((each) => each.brain).filter((each): each is string => typeof each === "string"))] };
  }

  /** What is due: work lent a token that is gone is stopped, and each conversation that is owed word is told, until each has been. */
  async alarm(): Promise<void> {
    const left = await this.#halt();
    const next = await this.#tell();
    const waits = [...(left ? [15_000] : []), ...(next === undefined ? [] : [next])];
    if (waits.length > 0) void this.ctx.storage.setAlarm(Date.now() + Math.min(...waits));
  }

  /** Tells each conversation that is owed word. Says how long until it is to be tried again, where some have not heard. */
  async #tell(): Promise<number | undefined> {
    const stored = await this.#load();
    if (!stored?.owed) return undefined;
    const { event, attempts } = stored.owed;
    const name = await grantName(stored.who);
    const heard = await Promise.all(stored.owed.to.map((each) => this.env.BRAIN.getByName(each).conditionReported("feishu", name, event).then((answer) => answer.ok, () => false)));
    const left = stored.owed.to.filter((_each, index) => !heard[index]);
    const after = await this.#load();
    if (after?.owed?.event !== event) return undefined;
    if (left.length === 0) delete after.owed;
    else after.owed = { event, attempts: attempts + 1, to: left };
    void this.ctx.storage.put("grant", after);
    return after.owed ? Math.min(600_000, 15_000 * 2 ** Math.min(attempts, 10)) : undefined;
  }

  #load(): Promise<Stored | undefined> {
    return this.ctx.storage.get<Stored>("grant");
  }

  async #key(): Promise<CryptoKey> {
    const secret = grantsKey(this.env);
    if (!secret) throw new Error("GRANTS_KEY is not set");
    const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), "HKDF", false, ["deriveKey"]);
    return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: new TextEncoder().encode("always-on-agents github grant"), info: new TextEncoder().encode(this.ctx.id.toString()) }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
}

export const hex = async (text: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * What an issue or a comment carries so that it can be found again: made from the call alone, it
 * shows nothing in the page and says nothing of who asked. It begins as every mark of the agent's
 * own does: what is written in a person's name comes back from GitHub looking like their words,
 * and by this it is known not to be a request of theirs (see the webhook in github.ts).
 */
async function markOf(grant: string, call: string, kind?: Op["kind"]): Promise<string> {
  return `<!-- always-on-agent:request:${(await hex(JSON.stringify([`github ${kind ?? "issue"}`, grant, call]))).slice(0, 32)} -->`;
}

/** The name of the object that holds this person's grant: theirs in that tenant, under that chat app. */
export function grantName(who: Who): Promise<string> {
  return hex(JSON.stringify(["github", who.tenant, who.chat_app_id, who.tenant_key, who.open_id]));
}

export function redirectUri(env: Env): string | undefined {
  const origin = env.PUBLIC_ORIGIN?.replace(/\/+$/, "");
  return origin && /^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) ? `${origin}/v1/github/oauth/callback` : undefined;
}

export const setUp = (env: Env) => Boolean(redirectUri(env) && grantsKey(env) && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);

/**
 * The repository as GitHub has it now, if it is one this tenant has connected: covered by an
 * installation of the App that belongs to the tenant, or (where no App is configured) linked to
 * the tenant by the operator. Asked with the tenant's own credential for it, never the person's:
 * that the person can reach a repository does not make it this tenant's.
 */
export async function repositoryOf(env: Env, tenant: string, repo: string, to: "write" | "read" = "write"): Promise<{ id: number; private: boolean; name: string; installation?: string } | "not_connected" | "unknown"> {
  const linked = await registry(env).githubRepo(repo);
  if (linked && linked.tenant !== tenant) return "not_connected";
  const app = Boolean(env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY);
  if (!app && !linked) return "not_connected";
  try {
    const credential = await githubTokenFor(env, tenant, repo, to);
    if (!credential) return "not_connected";
    const seen = await github(credential.token, `/repos/${repo}`);
    if (seen.status === 404 || (seen.status >= 300 && seen.status < 400)) return "not_connected";
    const found = seen.ok ? ((await seen.json().catch(() => null)) as { id?: unknown; private?: unknown; full_name?: unknown } | null) : null;
    return found && typeof found.id === "number" && typeof found.private === "boolean" && typeof found.full_name === "string" && found.full_name.toLowerCase() === repo.toLowerCase() ? { id: found.id, private: found.private, name: found.full_name, ...(credential.installation ? { installation: credential.installation } : {}) } : "unknown";
  } catch {
    return "unknown";
  }
}

type Kind = "issue" | "comment";
const NONE: Record<Kind, string> = { issue: "nothing was created", comment: "nothing was posted" };
const changed = (kind: Kind) => ({ error: `the person's GitHub authorisation changed while this was under way; ${NONE[kind]}. They can ask again` });
const uncertain = (kind: Kind) =>
  kind === "issue"
    ? "it could not be confirmed whether the issue was created; nothing more was sent, so that it is not created twice. Tell the person so, and that they can look at the repository's issues themselves: it is asked for anew only if they have seen that it is not there"
    : "it could not be confirmed whether the comment was posted; nothing more was sent, so that it is not posted twice. Tell the person so, and that they can look at the issue themselves: it is asked for anew only if they have seen that it is not there";
const why = (kind: Kind, reason: string): string | undefined =>
  ({
    changed: changed(kind).error,
    late: `this was not done in time; ${NONE[kind]}. The person can ask again`,
    unreachable: `GitHub could not be reached; ${NONE[kind]}. The person can ask again`,
    no_access: `GitHub did not let the person ${kind === "issue" ? "open an issue in" : "see"} that repository (they may not have access to it, or the GitHub App may not be allowed there); ${NONE[kind]}`,
    moved: `that name no longer means the repository it meant when this was asked; ${NONE[kind]}. The person can ask again, naming the repository as it is called now`,
    issues_off: "issues are turned off in that repository; nothing was created",
    not_accepted: `GitHub did not accept the ${kind} as written; ${NONE[kind]}`,
    no_target: "there is no issue or pull request of that number in that repository that the person can see; nothing was posted",
    withdrawn: `the person took this back, or what it waited as has ended; ${NONE[kind]}`,
    cancelled: `the person pressed cancel on the confirmation card; ${NONE[kind]}`,
    unconfirmed: `it was not confirmed by the person on its card in time (or it was kept from before such cards); ${NONE[kind]}. They can ask again`,
    revoked: `GitHub no longer takes the person's authorisation (it may have been taken away on GitHub); ${NONE[kind]}. If they ask again, they are asked to authorise anew first`,
    changed_since_shown: `what would be done changed after it was put before the person (another account, another audience, or what it is on); ${NONE[kind]}. Call this again to put it before them as it is now`,
    left: `the person is no longer in the chat this was asked in, so it was not put before them; ${NONE[kind]}`,
    audience: `the repository was made public after the person confirmed, so more people would see this than they were shown; ${NONE[kind]}. Call this again to put it before them as it is now`,
    superseded: `another ${kind} on the same thing was asked for in this conversation before this one was sent, and took its place; ${NONE[kind]}`,
    no_comment: "GitHub did not let the person comment there (the conversation may be locked, or they may not be allowed to); nothing was posted",
  })[reason];

/**
 * Whether whoever wrote a message may push to a repository (see Connector.writes): asked of
 * GitHub with their own authorisation, given here. In a chat, they are the person the chat says;
 * in a repository's own conversation, the account that wrote the comment, where someone of the
 * tenant has authorised as it.
 */
export async function grantWrites(env: Env, source: string, scope: Scope, by: { person: string; data: Record<string, unknown> }, repo: string): Promise<"yes" | "no" | "unconnected" | "unknown"> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return "unknown";
  try {
    if (source === "github") {
      const account = by.data.account;
      if (typeof account !== "number" || !Number.isSafeInteger(account)) return "unconnected";
      const noted = await registry(env).githubPersonGrant(scope.tenant, String(account));
      // Written under one binding of the account to a person: it has to be that binding still.
      const under = typeof by.data.binding === "string" ? by.data.binding : undefined;
      if (!noted || (under !== undefined && noted.binding !== under)) return "unconnected";
      return await env.GITHUB_GRANTS.getByName(noted.grant).canPush(repo.toLowerCase(), account, under);
    }
    const origin = (by.data.origin ?? {}) as Record<string, unknown>;
    const app = typeof origin.app_id === "string" ? await registry(env).feishuApp(origin.app_id) : null;
    if (!app || app.tenant !== scope.tenant || typeof origin.tenant_key !== "string" || !origin.tenant_key) return "unconnected";
    const name = await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: by.person });
    return await env.GITHUB_GRANTS.getByName(name).canPush(repo.toLowerCase());
  } catch {
    return "unknown";
  }
}

/**
 * Whether whoever wrote a comment on GitHub, and was known as a person of the tenant only by an
 * account they connected themselves, is still that person by that same binding: asked before
 * their word decides anything. "unknown": it could not be asked just now.
 */
export async function grantStillIs(env: Env, source: string, scope: Scope, by: { person: string; data: Record<string, unknown> }): Promise<boolean | "unknown"> {
  if (source !== "github") return true;
  const { account, binding } = by.data;
  if (typeof account !== "number" || typeof binding !== "string") return false;
  try {
    const noted = await registry(env).githubPersonGrant(scope.tenant, String(account));
    if (!noted || noted.binding !== binding) return false;
    const now = await env.GITHUB_GRANTS.getByName(noted.grant).personOf(account);
    return now !== null && now.binding === binding && memberKey(now.person) === by.person;
  } catch {
    return "unknown";
  }
}

/** How a person known only by an account they connected themselves is named where their word is kept: apart from every name an operator can give a member (those have no ":"). */
export const memberKey = (person: string) => `connected:${person}`;

export const githubCreateIssue: ConnectorTool = {
  name: "github_create_issue",
  description:
    "Opens an issue on GitHub as the person who asked, in their own name. Only when they ask for one. `repo` is the whole owner/name: work out the one repository they mean from the conversation and call this with it, without asking them to type owner/name out; if more than one could be meant, ask which first. Nothing is done until the person has seen it: the system puts exactly what would be done (the repository, the title, and the whole of the text) before them on a card only they see, and it is done only when they press confirm there. Nothing they write in the chat confirms it (not \"yes\", not \"对\"), so do not ask them to confirm in words; if they answer in words while the card is open, tell them to press it. To change anything, call this again as it should be: the earlier card stops working. The first time, they are also asked to authorise. Write `title` and `body` for what they asked for, from whatever they want it made of: what was said here, what you read for them, or what a piece of work found. If it is not plain which matter they mean, ask which.",
  effect: "act",
  confirms: true,
  optional: true,
  // Also where several people talk: for the one who asked, as them.
  shared: true,
  // Done once for a call, however often the call is made.
  follows: true,
  conditions: { if_none_found: "only if the work, having searched the repository's issues, found none: where the person asked for one to be opened only if there is none already. It is then opened only where every search the work made was answered whole and read to its last page" },
  parameters: { repo: { type: "string" }, title: { type: "string" }, body: { type: "string" } },
  run: (context, args) => act("issue", context, args),
};

export const githubComment: ConnectorTool = {
  name: "github_comment",
  description:
    "Posts a comment on an issue or a pull request on GitHub as the person who asked, in their own name (not a review of lines of code). Only when they ask for one. `repo` is the whole owner/name and `number` the issue or pull request: the one they mean, worked out from the conversation (or the one a piece of work they asked for found); if more than one could be meant, ask which first. Nothing is done until the person has seen it: the system puts exactly what would be done (the repository, which one it is on, and the whole of the text) before them on a card only they see, and it is done only when they press confirm there. Nothing they write in the chat confirms it (not \"yes\", not \"对\"), so do not ask them to confirm in words; if they answer in words while the card is open, tell them to press it. To change anything, call this again as it should be: the earlier card stops working. The first time, they are also asked to authorise. Write `body` for what they asked for, from whatever they want it made of. A mention (@name) notifies that person only if the person who asked wrote it so themselves; any other is shown and notifies no one.",
  effect: "act",
  confirms: true,
  optional: true,
  shared: true,
  follows: true,
  parameters: { repo: { type: "string" }, number: { type: "integer" }, body: { type: "string" } },
  run: (context, args) => act("comment", context, args),
};

/**
 * What became of an issue or a comment is one thing; what can be checked, or said, about it at the
 * moment is another. Whatever stops a call short (a check that cannot be made just now, something
 * that has changed since), one that is there is said to be there, and one that may be is said to
 * be not known: "nothing was created" is said only of one that certainly was not.
 */
async function act(kind: Kind, context: ToolContext, args: Record<string, unknown>): Promise<unknown> {
  const seen: { op?: () => Promise<Op | undefined> } = {};
  const result = await attempt(kind, context, args, seen);
  const failed = typeof result === "object" && result !== null && "error" in result;
  const now = failed ? await seen.op?.() : undefined;
  if (now?.stage === "posting" || now?.stage === "lost") return { error: uncertain(kind) };
  // Nothing is kept of this call here: nothing was done under it and nothing begun. Said as a
  // fact about what is kept, for whoever keeps count of what a request has had done.
  // (Only where it was looked for and is not there: a call stopped before that says nothing of what is kept.)
  if (failed && seen.op && !now) return { ...(result as Record<string, unknown>), untouched: true };
  // (Said where it was asked, as anything else is.)
  return (now?.stage === "posted" ? receipt(now) : undefined) ?? result;
}

/** What is said of one that is there. */
function receipt(op: Op, name = op.repo): Record<string, unknown> | undefined {
  if (op.kind === "comment") {
    if (!op.comment || op.number === undefined) return undefined;
    return { posted: true, repo: name, number: op.number, on: op.target?.title ?? "", url: op.comment.url, note: "The comment was posted as the person, in their name. Give them the link, and say what it is on." };
  }
  if (!op.issue) return undefined;
  return { created: true, repo: name, number: op.issue.number, url: op.issue.url, note: "The issue was created as the person, in their name. Give them the link." };
}

/** Why what was counted of some work's searches of issues does not show that it looked through them all; nothing where it does. */
function unsearched(reads: unknown): string | undefined {
  const search = (reads as { search?: { each?: Record<string, { pages?: unknown; last?: unknown; incomplete?: unknown }>; others?: unknown } } | undefined)?.search;
  const each = Object.values(search?.each ?? {});
  // A search that was refused, or failed, or was never answered is in no page that was read: it
  // is in the count of how the searches were answered. One such, and it was not all looked
  // through, whatever GitHub's reason (it answers 422 for what may not be seen, too). Only a
  // query the proxy itself turned away as not a query, before asking GitHub anything, was no
  // search: what it was put right into is what counts.
  const by = Object.entries((search as { by_status?: Record<string, unknown> } | undefined)?.by_status ?? {});
  if (by.some(([status, count]) => Number(count) > 0 && !/^2/.test(status) && status !== "rejected")) return "made a search that was refused or failed";
  if (!search || each.length === 0) return "made no search of the repository's issues that was read";
  if (search.others) return "made more searches than were told apart";
  if (each.some((one) => one.incomplete === true)) return "made a search that was not complete";
  // More found than GitHub gives of one search: its pages are not all there is. To be asked more narrowly.
  if (each.some((one) => (one as { cut?: unknown }).cut === true)) return "made a search that found more than GitHub gives of one search (it has to be made narrower to be read through)";
  if (each.some((one) => (one as { unsure?: unknown }).unsure === true)) return "made a search with more pages than could be kept track of";
  if (each.some((one) => one.last !== true)) return "made a search that was not read to its last page";
  // From the first page on, with none left out.
  const whole = (pages: unknown) => Array.isArray(pages) && pages.length > 0 && pages.length === Math.max(...(pages as number[])) && new Set(pages as number[]).size === pages.length && (pages as number[]).every((page) => Number.isInteger(page) && page >= 1);
  if (each.some((one) => !whole(one.pages))) return "made a search of which not every page was read";
  return undefined;
}

/** One thing read of a repository (see github-read.ts). */
export type ReadAsked = { what: "search"; query: string } | { what: "issue"; number: number } | { what: "file"; path: string; ref?: string };
export const READ_COMMENTS = 30;

/** The GET paths of GitHub's API one such reading is made with: of that repository, and nothing else. */
/**
 * Whether a search names a kind of thing (issue or pull request), either way, its value quoted or not: as a term of
 * its own, the qualifier at the term's start. Text in quotes is part of the term it is in, so words being looked
 * for (or a label's name) that read like one do not count.
 */
function namesKind(query: string): boolean {
  const terms = query.match(/(?:[^\s()"]+|"(?:\\.|[^"\\])*")+/g) ?? [];
  return terms.some((term) => /^-?(?:is|type):"?(?:issue|issues|pr|pull-request|pullrequest)\b/i.test(term));
}

export function readPaths(repo: string, asked: ReadAsked, as: { person?: boolean } = {}): string[] {
  // (Held to that repository whatever the query names, as the sandbox's searches are; one that is not a query then is asked as a plain search of it.)
  if (asked.what === "search") {
    const query = searchOf(asked.query, repo) ?? `repo:${repo}`;
    // Asked with a person's token of a GitHub App, a search has to say whether it is of issues or of pull requests
    // (GitHub turns one that does not down with 422). One that says nothing of kinds is asked as two, the whole of it
    // each time, one held to issues and one to pull requests. One that names a kind anywhere (outside quotes) is
    // asked once, as it is: GitHub takes two kinds named together as either, so adding one would change what it means.
    const kinds = as.person && !namesKind(asked.query) ? [`is:issue ${query}`, `is:pull-request ${query}`] : [query];
    return kinds.map((q) => `/search/issues?${new URLSearchParams({ q, advanced_search: "true", per_page: "20" })}`);
  }
  if (asked.what === "issue") return [`/repos/${repo}/issues/${asked.number}`, `/repos/${repo}/issues/${asked.number}/comments?per_page=${READ_COMMENTS}`];
  return [`/repos/${repo}/contents/${asked.path.split("/").map(encodeURIComponent).join("/")}${asked.ref ? `?${new URLSearchParams({ ref: asked.ref })}` : ""}`];
}

/** Every repository a text names whole: by its address on GitHub (the first two parts of the path), or as owner/name standing by itself, never part of some other address or path. In lower case. */
export function reposIn(text: string): string[] {
  const addresses = [...text.matchAll(/https?:\/\/(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)/gi)].map((found) => found[1]);
  const bare = [...text.replace(/https?:\/\/\S+/gi, " ").matchAll(/(?<![\w.\/-])([\w.-]+\/[\w.-]+)(?![\w\/-])/g)].map((found) => found[1]);
  return [...addresses, ...bare].map((found) => found.replace(/(\.git|[.\/])+$/i, "").toLowerCase());
}

async function attempt(kind: Kind, context: ToolContext, args: Record<string, unknown>, seen: { op?: () => Promise<Op | undefined> }): Promise<unknown> {
  const { env, origin, scope } = context;
  const none = NONE[kind];
  if (scope.kind !== "user" && scope.kind !== "chat") return { error: "this can only be done for one person, where they talk to the agent" };
  const redirect = redirectUri(env);
  if (!redirect || !setUp(env)) return { error: "acting on GitHub as a person is not set up on this deployment" };
  const app = await registry(env).feishuApp(origin.app_id ?? "");
  if (!app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: "acting on GitHub as a person is not set up for this conversation" };
  const who: Who = { tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person };
  const name = await grantName(who);
  const grant = env.GITHUB_GRANTS.getByName(name);

  // What is to be created: as it was kept, for a request carried on; as asked, for a new one.
  const kept = await grant.op(context.callId);
  seen.op = () => grant.op(context.callId);
  if (context.resuming && !kept) return changed(kind);
  // This very call has had its end, and nothing is kept of it here any more: not done again.
  if (!kept && context.after?.done) return { done: true, note: `This was done before, for this same request, and what was kept here of how it ended is gone. Nothing was sent again. Tell the person it was done, and that the ${kind} can be looked for on GitHub.` };
  // (A call's number is one kind of thing's: what was kept under it as the other is not this.)
  if (kept && (kept.kind ?? "issue") !== kind) return changed(kind);
  const repo = kept?.repo ?? String(args.repo ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/\/+$/, "").toLowerCase();
  let fresh: (Pick<Op, "title" | "body"> & Pick<Op, "kind" | "number" | "target">) | undefined;
  if (!kept) {
    // A new issue asked for here: whatever other one is still before the person to confirm in
    // this conversation (or confirmed and not sent) is over now, before anything about this one
    // is looked into. So it is over also where this one comes to nothing: named wrongly, too
    // long, in a repository that is not connected, or kept waiting on something else.
    await grant.retire(who, context.callId, scopeName(scope), context.sessionKey ?? "", context.run, { repo, title: String(args.title ?? "").trim(), raw: String(args.body ?? "").trim(), ...(kind === "comment" ? { kind, number: Number(args.number) } : {}) });
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return { error: "name the repository as owner/name" };
    const title = kind === "issue" ? String(args.title ?? "").trim() : "";
    const written = String(args.body ?? "").trim();
    const number = Number(args.number);
    if (kind === "issue" && (!title || title.length > MAX_TITLE)) return { error: `give the issue a title of at most ${MAX_TITLE} characters` };
    if (kind === "comment" && (!Number.isSafeInteger(number) || number < 1)) return { error: "say which issue or pull request, by its number" };
    if (kind === "comment" && !written) return { error: "a comment has to say something; nothing was posted" };
    if (written.length > MAX_BODY) return { error: `the body is too long: at most ${MAX_BODY} characters` };
    const own = [...context.said, ...context.recent];
    // The messages this request comes to rest on, beside the ones it was made in.
    const rests = new Set<number>();
    const relied = (index: number) => {
      rests.add(index);
      if (index < context.said.length) context.relied?.("said", index);
      else context.relied?.("recent", index - context.said.length);
    };
    // Whatever is asked for is put before the person whole and done only on their press (see Confirm): which
    // repository it goes to is that card's to settle. Where they have named it whole themselves, the request
    // rests on that message too.
    const named = own.findIndex((each) => reposIn(each.text).includes(repo));
    if (context.after) {
      // After a piece of work: in the repository that work was given to look into, and no other
      // the person has spoken of.
      const on = String(context.after.on ?? "").trim().replace(/^https:\/\/github\.com\//i, "").replace(/(\.git|\/)+$/i, "").toLowerCase();
      if (on !== repo) return { error: `the work this follows was not done on that repository${on ? ` (it was done on ${on})` : ""}; ${none}` };
      // An issue only if the work found none (as it was named to follow): only where its looking
      // shows that. By what was counted where the work's requests went out, search by search,
      // not by what the worker says: there was a search; every one was complete and read from
      // its first page to its last. Anything short of that is "could not find out".
      if (kind === "issue" && context.after.only_if === "if_none_found") {
        const short = unsearched((context.after.seen as { github_reads?: unknown } | undefined)?.github_reads);
        if (short) return { error: `the work ${short}, so it has not shown that there is no such issue; nothing was created. Tell the person what it did find and that it could not be found out whether there is one already; they can ask again` };
      }
    }
    if (named >= 0) relied(named);
    // In their name, a mention notifies someone only where they typed it so themselves: in what
    // they asked this time, or in an earlier message of theirs that this rests on. Which names
    // those are is what the chat connector noted of each message as it arrived, while it still
    // had its lines and its parts (not code, not a quotation, not a person of the chat they
    // mentioned there); a message it noted nothing of gives none.
    const theirs = new Set(own.filter((_, index) => index < context.said.length || rests.has(index)).flatMap((each) => (Array.isArray(each.data.handles) ? each.data.handles.map((name) => String(name).toLowerCase()) : [])));
    const body = inert(written, theirs);
    if (body.length > MAX_BODY) return { error: `the body is too long: at most ${MAX_BODY} characters` };
    fresh = kind === "comment" ? { title: "", body, kind, number } : { title, body, kind: undefined, number: undefined };
  }
  // Where several people talk: only in a chat the chat service says, now, is the organisation's own. Asked on every call.
  if (scope.kind === "chat") {
    let is: ReturnType<typeof chatIs> = "unknown";
    try {
      is = chatIs(await chatFactsFor(env, app.app_id, scope.id), who.tenant_key);
    } catch {
      // Not known.
    }
    if (is !== "internal") return { error: `${is === "external" ? "this chat includes people from outside the organisation" : "it could not be confirmed that this chat is the organisation's own"}, so nothing is done on GitHub in a person's name from here; ${none}. They can ask in a direct chat` };
  }
  const standing = await grant.standing();
  if (context.resuming && standing.generation !== context.resuming.generation) return changed(kind);
  // Last, with nothing waited for between this and the sending but the sending's own checks:
  // The repository is one of this tenant's, now: also for a request carried on.
  const repository = await repositoryOf(env, scope.tenant, repo);
  if (repository === "unknown") return { error: `it could not be confirmed with GitHub that this repository is one this organisation has connected; ${none}. The person can ask again later` };
  if (repository === "not_connected" || (kept && kept.repo_id !== repository.id)) return { error: `that repository is not one this organisation has connected here (the GitHub App is not installed for it), so nothing is done there; ${none}` };

  // What is put before them to confirm is put there whole: one too long for a card is not shortened, and not sent on the strength of part of it.
  if (!kept && !confirmable(repository.name, fresh!.title, fresh!.body)) {
    return { error: `what is done in the person's name is shown to them whole to confirm first, and this is too long to be shown whole on a card; ${none}. Make it shorter and call this again` };
  }
  const place = { session: context.sessionKey ?? "", ...(context.run ? { run: context.run } : {}), where: scope.kind === "chat" ? ("chat" as const) : ("private" as const) };
  const begin = () => grant.begin(who, context.callId, { repo, repo_id: repository.id, private: repository.private, ...fresh! }, scopeName(scope), context.after?.until, { ...place, confirm: { name: repository.name, raw: String(args.body ?? "").trim() } });
  let op = kept ? ((await grant.confirmKept(context.callId, { ...place, name: repository.name })) ?? kept) : await begin();
  // Exactly this is kept as before the person on a card. That is so only while a request here waits on that card:
  // one kept there whose wait was never kept here (the answer to keeping it was lost, say) is before nobody. It is
  // over, and this is put before them afresh.
  if (typeof op === "object" && "same" in op && standing.authorised === true && context.waits && !context.waits(`github.confirm.${name}.${op.same}`)) {
    await grant.confirmUnshown(op.same);
    op = await begin();
  }
  if (op === "full") return { error: `too many issues and comments were asked for and are still being kept track of for this person; ${none}. Try again later` };
  // (Exactly this already waits for them to authorise: nothing new is begun, and they are shown nothing more.)
  if ("same" in op && standing.authorised !== true) return { error: `exactly this ${kind} already waits for the person to authorise on GitHub, by the link they were sent; ${NONE[kind]} and nothing new was started` };
  if ("same" in op) return { error: `exactly this ${kind} is already before the person on a confirmation card, and only their pressing confirm on it has it done; ${NONE[kind]} and no new card was sent. Nothing they write in the chat confirms it: tell them to press 「${kind === "comment" ? "确认发表" : "确认创建"}」 (or 「取消」) on that card` };
  if (op.generation !== standing.generation) return changed(kind);
  // Put before the person to confirm, and not confirmed (yet): nothing is sent. While it is
  // before them the request waits on that, as it would on their authorisation: the card goes to
  // them alone (where they asked if it can be shown to them alone there, directly otherwise), and
  // once they have pressed confirm this same call is made again and goes on from here.
  // (Only once they have authorised: the card says as whom, to whom and on what, as their own token sees it. Before
  // that, they are asked to authorise, below; once they have, this same call is made again and the card is shown.)
  if (op.confirm && op.confirm.state !== "approved" && op.stage !== "failed" && standing.authorised === true) {
    // (Its time to be confirmed in starts now that it can be put before them: not while they were authorising.)
    const from = await grant.confirmFrom(context.callId);
    if (from?.confirm) op = from;
    const confirm = op.confirm!;
    if (confirm.state !== "shown" || Date.now() >= Math.min(confirm.expires_at, op.deadline)) return { error: why(kind, "unconfirmed") };
    return { waiting: { on: "confirmation", subject: name, condition: `github|confirm|${name}|${confirm.id}`, generation: op.generation, until: Math.min(confirm.expires_at, op.deadline), interaction: `github.confirm.${name}.${confirm.id}`, ...(scope.kind === "chat" ? { privately: "here" as const } : {}), request: op.kind === "comment" ? { repo: op.repo, number: op.number } : { repo: op.repo, title: op.title } } } satisfies Waiting;
  }
  // (One left as not known is looked for again, where there is a token to look with.)
  const done = op.stage === "posted" || op.stage === "failed" ? op : standing.authorised === "later" ? "later" : standing.authorised || op.stage === "lost" ? await grant.post(context.callId) : "unauthorised";
  if (done === undefined) return changed(kind);
  // Once it was sent, or may have been, nothing that fails afterwards says that it was not created.
  if ((op.stage === "posting" || op.stage === "lost") && typeof done === "string") return { error: uncertain(kind) };
  // Put off, with nothing sent: it comes round again once what the person has said is taken up.
  if (done === "held") return { held: true, error: `the person has said something that has not been taken up yet, so this is put off until it has been; ${none} so far. It comes round again by itself after that: do not do it another way, and do not tell them it failed` };
  if (done === "later") return { error: `GitHub could not be asked just now whether the person's authorisation still stands; ${none}, and nothing about their authorisation was changed. They can ask again in a little while` };
  if (done === "unauthorised") {
    if (Date.now() >= op.deadline) return { error: why(kind, "late") };
    const about = kind === "comment" ? `${op.repo}#${op.number}` : op.title;
    const invitation = await grant.invite(who, redirect, standing.generation, { brain: scopeName(scope), call: context.callId, text: context.said.map((each) => each.text.trim()).filter(Boolean).join(" ") || about, where: scope.kind === "chat" ? "chat" : "private", ...(kind === "comment" ? { action: `在 ${op.repo}#${op.number} 下发表评论` } : {}) });
    if (invitation === "superseded") return { error: `the person's GitHub authorisation changed just now; ${none}. They can ask again` };
    if (invitation === "full") return { error: `too many authorisations were begun and not finished in the last hour; ${none}. They can ask again later` };
    return { waiting: { on: "authorisation", subject: name, condition: `github|auth|${name}|${invitation.nonce}`, generation: invitation.generation, until: Math.min(invitation.expires_at, op.deadline), interaction: `github.${name}.${invitation.nonce}`, ...(scope.kind === "chat" ? { privately: true as const } : {}), request: kind === "comment" ? { repo: op.repo, number: op.number } : { repo: op.repo, title: op.title } } } satisfies Waiting;
  }
  if (done.stage === "lost") return { error: uncertain(kind) };
  // Said where it was asked: what was done, or why not.
  const made = done.stage === "posted" ? receipt(done, repository.name) : undefined;
  return made ?? { error: why(kind, done.why ?? "") ?? `the ${kind} was not ${kind === "issue" ? "created" : "posted"}` };
}

export const githubDisconnect: ConnectorTool = {
  name: "github_disconnect",
  description: "Takes away, here, the person's authorisation to act on GitHub as them: when they ask for that outright. They are asked to authorise again the next time they want something done as them.",
  effect: "act",
  optional: true,
  parameters: {},
  run: async (context) => {
    const { env, origin, scope } = context;
    const app = await registry(env).feishuApp(origin.app_id ?? "");
    if (scope.kind !== "user" || !app || app.tenant !== scope.tenant || !origin.tenant_key) return { error: "this can only be done by the person, in their own chat with the agent" };
    await env.GITHUB_GRANTS.getByName(await grantName({ tenant: scope.tenant, chat_app_id: app.app_id, tenant_key: origin.tenant_key, open_id: context.person })).drop();
    return { ok: true, note: "Their authorisation is no longer used here, and what was kept of it is gone. GitHub still lists the app as authorised until they remove it there themselves (Settings → Applications → Authorized GitHub Apps): tell them both." };
  },
};

/** Whether a condition of this connector's holds: the person's authorisation, for the request that was shown one invitation. */
export async function grantHolds(env: Env, scope: Scope, condition: string, generation: number): Promise<Holds | undefined> {
  const part = condition.split("|");
  if (part[0] !== "github") return undefined;
  if (part[1] === "read") return readHolds(env, scope, condition, generation);
  if ((scope.kind !== "user" && scope.kind !== "chat") || (part[1] !== "auth" && part[1] !== "confirm") || part.length !== 4 || !/^[0-9a-f]{64}$/.test(part[2])) return { state: "gone" };
  // (That the person has confirmed an issue put before them: see Confirm.)
  if (part[1] === "confirm") return env.GITHUB_GRANTS.getByName(part[2]).confirmed(generation, part[3]);
  return env.GITHUB_GRANTS.getByName(part[2]).covers(generation, part[3]);
}

/**
 * Whether what was read as a person (github_read) may still be said: under the same giving of their authorisation,
 * of the repository of that number as one of this organisation's, and, where several people talk, in a chat that is
 * the organisation's own with them still in it. Asked afresh each time. Throws where that cannot be found out.
 */
export function readCondition(grant: string, repo: string, repoId: number, account: number, mark: string): string {
  return `github|read|${grant}|${repo}|${repoId}|${account}|${mark}`;
}

async function readHolds(env: Env, scope: Scope, condition: string, generation: number): Promise<Holds> {
  const found = /^github\|read\|([0-9a-f]{64})\|([\w.-]+\/[\w.-]+)\|(\d+)\|(\d+)\|([A-Za-z0-9_-]+)$/.exec(condition);
  if (!found || (scope.kind !== "user" && scope.kind !== "chat")) return { state: "gone" };
  const [, name, repo, repoId, account, mark] = found;
  const grant = env.GITHUB_GRANTS.getByName(name);
  if (!(await grant.holds({ generation, mark, account: Number(account) }))) return { state: "gone" };
  // And they can still read it themselves: that the organisation may, and their authorisation stands, does not say so.
  const sees = await grant.sees(repo, Number(repoId));
  if (sees === "later" || sees === "unreachable") throw new Error("whether the person can still read that repository could not be found out just now");
  if (typeof sees !== "object" || sees.account !== Number(account) || sees.generation !== generation || sees.mark !== mark) return { state: "gone" };
  const repository = await repositoryOf(env, scope.tenant, repo, env.GITHUB_APP_ID || env.GITHUB_APP_PRIVATE_KEY ? "read" : "write");
  if (repository === "unknown") throw new Error("whether that repository is still the organisation's could not be found out just now");
  if (repository === "not_connected" || repository.id !== Number(repoId)) return { state: "gone" };
  if (scope.kind === "chat") {
    const who = await grant.whose();
    if (!who) return { state: "gone" };
    const is = chatIs(await chatFactsFor(env, who.chat_app_id, scope.id), who.tenant_key);
    if (is === "unknown") throw new Error("whether this chat is still the organisation's own could not be found out just now");
    if (is !== "internal") return { state: "gone" };
    const there = await personInChat(env, who.chat_app_id, scope.id, who.open_id);
    if (there === "unknown") throw new Error("whether the person is still in this chat could not be found out just now");
    if (!there) return { state: "gone" };
  }
  return { state: "holds", since: 0 };
}

const CONFIRMS = /^github\.confirm\.([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/;

/** A confirmation card that is before nobody any more is over (see Connector.unshown); a link to authorise by serves whoever asks next, and stays. */
export async function grantUnshown(env: Env, interaction: string): Promise<void> {
  const found = CONFIRMS.exec(interaction);
  if (found) await env.GITHUB_GRANTS.getByName(found[1]).confirmUnshown(found[2]);
}

/** How one of this module's invitations that is over ended, where it has words of its own for that: a confirmation card's. */
export async function grantEnded(env: Env, interaction: string): Promise<Ended | undefined> {
  const found = CONFIRMS.exec(interaction);
  return found ? env.GITHUB_GRANTS.getByName(found[1]).confirmEnded(found[2]) : undefined;
}

/**
 * A choice pressed on a confirmation card (see Connector.pressed). Whose record is looked in is
 * worked out from who the chat connector says pressed, and from nothing else: the same way a
 * request of theirs finds it. So a word pressed by anyone but the person the card was made for
 * (another member, someone of another organisation, the same id under another app or tenant) is
 * looked for where it is not, and is nobody's. The word itself says only which button of which
 * card: where the request was made, which call it is, which repository and what text are what
 * that person's record says. Nothing here creates anything: the request that waits on the
 * confirmation is told to ask again, and goes on under its own call.
 */
export async function grantPressed(env: Env, source: string, by: Presser, press: string): Promise<Pressed | undefined> {
  if (!setUp(env) || !/^[A-Za-z0-9_-]{20,100}$/.test(press)) return undefined;
  const app = typeof by.origin.app_id === "string" ? await registry(env).feishuApp(by.origin.app_id) : null;
  if (!app || app.tenant !== by.tenant || !by.origin.tenant_key || !by.person) return undefined;
  const name = await grantName({ tenant: by.tenant, chat_app_id: app.app_id, tenant_key: by.origin.tenant_key, open_id: by.person });
  const decided = await env.GITHUB_GRANTS.getByName(name).decide(press, source);
  if (!decided) return undefined;
  const { state, first } = decided;
  if (state === "approved") return { ok: true, say: first ? "已确认，正在提交。结果会回到你提出请求的地方" : "已经确认过了，不会重复提交" };
  if (state === "cancelled") return first ? { ok: true, say: "已取消，不会提交" } : { ok: false, say: "这张卡片已经取消，没有提交。需要的话请重新提出" };
  if (state === "sent") return { ok: false, say: "已经提交了，无法取消" };
  if (state === "superseded") return { ok: false, say: "这份草稿已经被之后的请求取代，这张卡片不再有效，没有提交" };
  return { ok: false, say: "这张卡片已经失效，没有提交。需要的话请重新提出" };
}

/** Whether the tool is for whoever wrote this message: written to the agent, through a chat app of a tenant, on a deployment where this is set up. */
export async function grantOffers(env: Env, event: InboundEvent): Promise<string[]> {
  const appId = (event.data?.origin as { app_id?: unknown } | undefined)?.app_id;
  if ((event.data?.direct !== true && event.data?.group !== true) || typeof appId !== "string" || !setUp(env)) return [];
  // (Reading a repository's issues and files too: see github-read.ts.)
  return (await registry(env).feishuApp(appId)) ? ["github_read", githubCreateIssue.name, githubComment.name, githubDisconnect.name] : [];
}

export async function grantInvitation(env: Env, interaction: string): Promise<Invitation | null | undefined> {
  const confirms = CONFIRMS.exec(interaction);
  if (confirms) {
    const card = await env.GITHUB_GRANTS.getByName(confirms[1]).confirmCard(confirms[2]);
    // Nothing is sent now, and it is certain that nothing was: tried again later.
    if (card && "later" in card) throw new DeliveryDeferred("what the card is to show could not all be found out just now", card.later, true);
    return card;
  }
  const found = /^github\.([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(interaction);
  return found ? env.GITHUB_GRANTS.getByName(found[1]).card(found[1], found[2]) : undefined;
}

/** The person took their authorisation of the App away on GitHub: every grant of that account, in every tenant, is over. */
export async function authorisationRevoked(env: Env, account: number): Promise<number> {
  const names = await registry(env).githubGrantsOf(String(account));
  await Promise.all(names.map((each) => env.GITHUB_GRANTS.getByName(each).drop(account)));
  return names.length;
}

/** Where GitHub sends the person's browser after they have authorised. Nothing here trusts the browser. */
export async function grantCallback(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const state = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(url.searchParams.get("state") ?? "");
  if (!state || !setUp(env)) return page("这个链接无法使用", "请回到聊天里，重新向我发起请求。", 400);
  const grant = env.GITHUB_GRANTS.getByName(state[1]);
  const invitation = await grant.redeem(state[2]);
  if (!invitation || (await grantName(invitation.who)) !== state[1]) return page("这个链接已经用过或已失效", "链接只能使用一次，并且 10 分钟内有效。请回到聊天里，重新向我发起请求。", 400);
  const failed = page("授权没有成功", "请回到聊天里，需要的话再跟我说一遍。如果一直不成功，请联系管理员。", 400);
  const succeeded = page("授权成功", "现在可以回到聊天里。如果你刚才的请求还在等待，我会接着处理，不用再发一遍。");
  // From here the invitation is spent: however this ends, whoever waits on it is told.
  const refused = async (why: string, shown = failed) => {
    console.log(JSON.stringify({ github_authorisation_refused: why }));
    return (await grant.refuse(state[2])) === "done" ? succeeded : shown;
  };
  try {
    const code = url.searchParams.get("code") ?? "";
    if (url.searchParams.has("error") || !/^[A-Za-z0-9_-]{1,512}$/.test(code)) return await refused("not_consented", page("没有授权", "你没有完成授权，我不会以你的身份在 GitHub 上做任何事。需要时可以回到聊天里重新发起请求。"));
    const exchange = await fetch(TOKEN, { method: "POST", headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID!, client_secret: env.GITHUB_CLIENT_SECRET!, code, redirect_uri: invitation.redirect, code_verifier: invitation.verifier }), signal: AbortSignal.timeout(20_000) });
    const issued = (((await exchange.json().catch(() => null)) as unknown) ?? {}) as Partial<Issued>;
    if (!exchange.ok || typeof issued.access_token !== "string" || !issued.access_token) return await refused("exchange_failed");
    // Whose token it is: by GitHub's number for the account, which never changes hands.
    const asked = await github(issued.access_token, "/user");
    const account = (asked.ok ? await asked.json().catch(() => null) : null) as { id?: unknown; login?: unknown } | null;
    if (!account || typeof account.id !== "number" || typeof account.login !== "string") return await refused("identity_unknown");
    if (!/^[A-Za-z0-9-]{1,39}$/.test(account.login)) return await refused("identity_unknown");
    // Nothing is acted with yet. Whoever is at this browser may have been handed someone else's
    // link, and GitHub does not ask again once the App is authorised: they are shown the account
    // and asked. What they send back carries a word only this page was given.
    const confirm = await grant.hold(state[2], invitation.generation, issued as Issued, { id: account.id, login: account.login });
    if (!confirm) return await refused("superseded");
    return page("确认使用这个 GitHub 账号", `即将把 GitHub 账号 @${account.login} 交给聊天里向我发起这次请求的人使用：之后我会按那个人在聊天里的要求，以 @${account.login} 的名义在 GitHub 上操作；@${account.login} 在这个组织接入的仓库里向我提出的请求，也会被当作那个人提出的。如果这次请求不是你自己在聊天里发起的（比如链接是别人发给你的），请直接关闭这个页面。`, 200, `<form method="post" action="/v1/github/oauth/confirm"><input type="hidden" name="state" value="${state[1]}.${state[2]}"><input type="hidden" name="confirm" value="${confirm}"><button type="submit">是我发起的，确认</button></form>`);
  } catch {
    return await refused("interrupted");
  }
}

/** The person at the browser said the account is to be used. */
export async function grantConfirm(request: Request, env: Env): Promise<Response> {
  const form = await request.formData().catch(() => null);
  const state = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{20,100})$/.exec(String(form?.get("state") ?? ""));
  const confirm = String(form?.get("confirm") ?? "");
  if (!state || !/^[A-Za-z0-9_-]{20,100}$/.test(confirm) || !setUp(env)) return page("这个链接无法使用", "请回到聊天里，重新向我发起请求。", 400);
  const grant = env.GITHUB_GRANTS.getByName(state[1]);
  try {
    const how = await grant.install(state[2], confirm);
    if (how === "done") return page("授权成功", "现在可以回到聊天里。如果你刚才的请求还在等待，我会接着处理，不用再发一遍。");
    if (how === undefined) return page("这个链接已经用过或已失效", "请回到聊天里，重新向我发起请求。", 400);
    console.log(JSON.stringify({ github_authorisation_refused: "another_person" }));
    await grant.refuse(state[2]);
    return page("这个 GitHub 账号不能用在这里", "在这个组织里，这个 GitHub 账号已经属于另一位成员，或者你已经授权过另一个 GitHub 账号。要换账号，请先在聊天里让我取消原来的授权；否则请用你自己的账号重新操作，或联系管理员。", 403);
  } catch {
    return page("授权没有成功", "请回到聊天里，需要的话再跟我说一遍。如果一直不成功，请联系管理员。", 400);
  }
}

/** A page of this module's own words: nothing from the request is written into it but what was checked letter by letter first. */
export function page(title: string, body: string, status = 200, form = "", formTo = "'self'"): Response {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:18vh auto;padding:0 1.5rem;color:#1f2329}h1{font-size:1.4rem}p{line-height:1.7;color:#51565d}button{font-size:1rem;padding:.6rem 1.2rem;border:0;border-radius:.4rem;background:#1f2329;color:#fff}</style></head><body><h1>${title}</h1><p>${body}</p>${form}</body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formTo}; frame-ancestors 'none'`, "x-content-type-options": "nosniff" } });
}
