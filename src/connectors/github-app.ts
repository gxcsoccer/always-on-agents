/**
 * GitHub App credentials: short-lived tokens issued per installation and narrowed to one repository.
 *
 * This is what keeps tenants apart on GitHub. A token is minted from an installation that belongs
 * to the tenant, and GitHub itself refuses to issue it for a repository the installation does not
 * cover. Nothing here can reach a repository of another tenant, whatever a task asks for.
 *
 * NOT YET VERIFIED AGAINST A REAL GITHUB APP. The JWT construction is tested (the signature
 * verifies against the public key); the token exchange follows GitHub's documented API.
 */
import { TOKEN_PERMISSIONS, guidanceEnabled, type TokenUse } from "./github-capabilities";
export type { TokenUse } from "./github-capabilities";
import { githubFetch } from "./github-call";
import type { Env } from "../env";
import { type ChatRepoLink, registry } from "../registry";
import { chatFactsFor } from "./feishu-api";
import { chatIs } from "./feishu-docs";

const API = "https://api.github.com";

/**
 * A token good for one repository, or undefined if the tenant has no installation that covers it.
 *
 * A half-configured App (an id without a key, or the reverse) yields nothing rather than falling
 * back to a broader credential. The deployment-wide GITHUB_TOKEN is used only when no App is
 * configured at all, which is the local-development setup.
 */
export async function githubTokenFor(env: Env, tenant: string, repo: string, to: TokenUse = "write", only?: string, repoId?: number): Promise<{ token: string; expires_at: number; installation?: string } | undefined> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  // One that can only read is never the deployment's own token, which can do whatever it was made for.
  if (!env.GITHUB_APP_ID && !env.GITHUB_APP_PRIVATE_KEY) return env.GITHUB_TOKEN && to === "write" ? { token: env.GITHUB_TOKEN, expires_at: Date.now() + 60 * 60_000 } : undefined;
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;

  const jwt = await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY);
  // (Where the identity it is to be read with names its installation: that one alone, never another of the same name.)
  for (const installation of (await registry(env).githubInstallations(tenant)).filter((each) => only === undefined || each === only)) {
    const response = await fetch(`${API}/app/installations/${encodeURIComponent(installation)}/access_tokens`, {
      method: "POST",
      // A redirect is not followed with the App's key.
      redirect: "manual",
      headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "content-type": "application/json" },
      // Narrowed to the one repository and to what the agent does: read and push code, comment.
      // Or, asked for to read with: the same three, to read only.
      // Or "public": allowed nothing but what every token of an installation is (to see that the
      // repository is there). GitHub answers it for what anyone may read of a public repository
      // (its issues, its pull requests, the search of them), counted as its own and not against
      // an address shared with strangers; of a private one it gives it none of those. (Seen
      // against GitHub itself on 2026-11-27.)
      // Or "cover": the same as "public", for a repository of any kind, only ever to prove that the installation covers
      // it (which repository it is, by GitHub's number and name), never to read anything of it with.
      // Or "issues" / "pulls": to read only that kind of thing in it, and nothing else.
      body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: TOKEN_PERMISSIONS[to] }),
    });
    // 422 means this installation does not cover a repository of that name; another one might.
    if (response.status === 422 || response.status === 404) continue;
    if (!response.ok) throw new Error(`GitHub refused to issue a token: ${response.status}`);
    const body = (await response.json()) as { token: string; expires_at: string; repositories?: { id?: number; full_name?: string; private?: unknown; visibility?: unknown }[] };
    // The request names the repository without its owner. Check the token is for the one we mean:
    // two owners can each have a repository of the same name.
    // and it must be for that repository alone.
    if (body.repositories?.length !== 1 || body.repositories[0].full_name?.toLowerCase() !== repo.toLowerCase()) continue;
    if (repoId !== undefined && body.repositories[0].id !== repoId) continue;
    // One for what anyone may read is for a repository anyone may read: GitHub says with the token
    // whether it is. Of one that is not public it would be given nothing of the issues anyway, but
    // how it is turned away (and against which count) would tell a private repository that is
    // there from one that is not. None, then, and the read is as a stranger's. (One made private
    // after this is no longer answered for by GitHub itself.)
    if (to === "public" && (body.repositories[0].private !== false || (body.repositories[0].visibility !== undefined && body.repositories[0].visibility !== "public"))) continue;
    // Which installation it came from is kept with it: that installation may be given to another tenant later.
    if (guidanceEnabled(env) && Number.isSafeInteger(body.repositories[0].id)) {
      await registry(env).firstGithubUse({ tenant, installation, repo: repo.toLowerCase(), id: body.repositories[0].id! }).catch(() => {});
    }
    return { token: body.token, expires_at: Date.parse(body.expires_at), installation };
  }
  return undefined;
}

/**
 * Whether one installation covers a repository now, and the name still means the repository it
 * meant (by GitHub's number for it): asked of GitHub with the App's own identity, by having it
 * issue, for that repository alone, a token that is allowed nothing. "unknown" where GitHub gave
 * no answer about that.
 */
export async function covers(env: Env, installation: string, repo: string, repoId: number): Promise<boolean | "unknown"> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY || !/^[\w.-]+\/[\w.-]+$/.test(repo)) return false;
  try {
    const response = await fetch(`${API}/app/installations/${encodeURIComponent(installation)}/access_tokens`, {
      method: "POST",
      // A redirect is not followed with the App's key.
      redirect: "manual",
      headers: { authorization: `Bearer ${await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY)}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent", "content-type": "application/json" },
      body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { metadata: "read" } }),
      signal: AbortSignal.timeout(20_000),
    });
    if (response.status === 422 || response.status === 404) return false;
    if (!response.ok) return "unknown";
    const body = (await response.json()) as { repositories?: { id?: unknown; full_name?: string }[] };
    return body.repositories?.length === 1 && body.repositories[0].full_name?.toLowerCase() === repo.toLowerCase() && body.repositories[0].id === repoId;
  } catch {
    return "unknown";
  }
}

/** Asked of GitHub as the App itself. */
async function asApp(env: Env, path: string): Promise<Response | undefined> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) return undefined;
  return githubFetch(`${API}${path}`, { headers: { authorization: `Bearer ${await appJwt(env.GITHUB_APP_ID, env.GITHUB_APP_PRIVATE_KEY)}`, accept: "application/vnd.github+json", "user-agent": "always-on-agent" }, signal: AbortSignal.timeout(20_000) }, { entry: "app", credential: "app" });
}

/**
 * Which installation of the App covers a repository, and whose account it is on (by GitHub's
 * number for the account, and whether it is a person's own), whoever's the installation is here
 * (or nobody's yet): as GitHub says to the App itself. None where GitHub names none, or gave no
 * answer.
 */
export async function installationOver(env: Env, repo: string): Promise<{ id: string; account: { id: number; login: string; personal: boolean } } | undefined> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return undefined;
  const found = await asApp(env, `/repos/${repo}/installation`).catch(() => undefined);
  const body = (found?.ok ? await found.json().catch(() => null) : null) as { id?: unknown; account?: { id?: unknown; login?: unknown; type?: unknown } } | null;
  const account = body?.account;
  return body && typeof body.id === "number" && account && typeof account.id === "number" && typeof account.login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(account.login) ? { id: String(body.id), account: { id: account.id, login: account.login, personal: account.type === "User" } } : undefined;
}

/**
 * Which of GitHub's events an installation of the App takes, and what it may do, as GitHub says to the App itself now
 * (an installation accepts what the App asks for: until it has, it is not sent the events). None where that could not
 * be found out.
 */
/**
 * How one installation of the App stands, as GitHub says now: what it is sent and allowed, whether it is suspended, and
 * where on GitHub its settings are; or that it is certainly not there (404, 410); or not known (anything else). Only
 * the first two are answers: a server's trouble, a timeout, or the App's own credential refused, are not.
 */
export type InstallationOwner = { id: number; login: string; type: "Organization" | "User" };
export type InstallationState =
  | { state: "ok" | "suspended"; events: string[]; permissions: Record<string, string>; html_url?: string; account?: string; owner?: InstallationOwner }
  | { state: "gone" }
  | { state: "unknown" };
export async function installationState(env: Env, installation: string): Promise<InstallationState> {
  const found = await asApp(env, `/app/installations/${encodeURIComponent(installation)}`).catch(() => undefined);
  if (found && (found.status === 404 || found.status === 410)) return { state: "gone" };
  const body = (found?.ok ? await found.json().catch(() => null) : null) as { events?: unknown; permissions?: unknown; suspended_at?: unknown; html_url?: unknown; account?: { login?: unknown; type?: unknown; id?: number } } | null;
  if (!Array.isArray(body?.events) || !body.events.every((each) => typeof each === "string") || typeof body.permissions !== "object" || body.permissions === null) return { state: "unknown" };
  const page = typeof body.html_url === "string" && /^https:\/\/github\.com\/[\w./-]+$/.test(body.html_url) ? body.html_url : undefined;
  const account = typeof body.account?.login === "string" && /^[A-Za-z0-9-]{1,100}$/.test(body.account.login) ? body.account.login : undefined;
  const accountType = body.account?.type, id = body.account?.id;
  const owner = account && Number.isSafeInteger(id) && id! > 0 && (accountType === "User" || accountType === "Organization")
    ? { id: id!, type: accountType, login: account } as InstallationOwner : undefined;
  return { state: body.suspended_at ? "suspended" : "ok", events: body.events, permissions: body.permissions as Record<string, string>, ...(page ? { html_url: page } : {}), ...(account ? { account } : {}), ...(owner ? { owner } : {}) };
}

/** What the App's installation is sent and allowed, where it is installed and not suspended: nothing otherwise. */
export async function installationAllows(env: Env, installation: string): Promise<{ events: string[]; permissions: Record<string, string> } | undefined> {
  const now = await installationState(env, installation);
  return now.state === "ok" ? { events: now.events, permissions: now.permissions } : undefined;
}

/**
 * The App itself, as GitHub says: what it is sent and asks for (whatever any installation accepted of that), and where
 * its settings are, built from its owner and name (GitHub gives no address of them). Kept ten minutes.
 */
export type AppSetup = { events: string[]; permissions: Record<string, string>; settings: string };
let appSetupKept: { app: string; at: number; setup: AppSetup } | undefined;
/** Forgets what was kept of the App (for tests, where the App changes between them). */
export const forgetAppSetup = () => void (appSetupKept = undefined);
export async function appSetup(env: Env, fresh = false): Promise<AppSetup | undefined> {
  if (!fresh && appSetupKept && appSetupKept.app === env.GITHUB_APP_ID && Date.now() - appSetupKept.at < 10 * 60_000) return appSetupKept.setup;
  const found = await asApp(env, "/app").catch(() => undefined);
  const body = (found?.ok ? await found.json().catch(() => null) : null) as { slug?: unknown; events?: unknown; permissions?: unknown; owner?: { login?: unknown; type?: unknown } } | null;
  if (!body || !Array.isArray(body.events) || typeof body.permissions !== "object" || body.permissions === null) return undefined;
  const slug = typeof body.slug === "string" && /^[A-Za-z0-9-]{1,100}$/.test(body.slug) ? body.slug : undefined;
  const owner = typeof body.owner?.login === "string" && /^[A-Za-z0-9-]{1,100}$/.test(body.owner.login) ? body.owner.login : undefined;
  const settings = !slug ? "https://github.com/settings/apps" : body.owner?.type === "Organization" && owner ? `https://github.com/organizations/${owner}/settings/apps/${slug}` : body.owner?.type === "User" ? `https://github.com/settings/apps/${slug}` : "https://github.com/settings/apps";
  const setup = { events: body.events.filter((each): each is string => typeof each === "string"), permissions: body.permissions as Record<string, string>, settings };
  appSetupKept = { app: env.GITHUB_APP_ID ?? "", at: Date.now(), setup };
  return setup;
}

const installedFrom = new Map<string, string>();
/** Where on GitHub the App is installed, or given more repositories: by the App's own name there, which GitHub tells it. None where that could not be found out. */
export async function installAddress(env: Env): Promise<string | undefined> {
  const known = installedFrom.get(env.GITHUB_APP_ID ?? "");
  if (known) return known;
  const found = await asApp(env, "/app").catch(() => undefined);
  const slug = ((found?.ok ? await found.json().catch(() => null) : null) as { slug?: unknown } | null)?.slug;
  if (typeof slug !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(slug)) return undefined;
  const address = `https://github.com/apps/${slug}/installations/new`;
  installedFrom.set(env.GITHUB_APP_ID!, address);
  return address;
}

/**
 * Whether a credential issued for a tenant is still that tenant's to use. One issued through the
 * App is, while the installation it came from is the tenant's; one that does not say which
 * installation that was (an earlier version kept them so) is not known to be, and is asked for
 * again. The deployment's own token, of local development, comes from no installation.
 */
export async function fromTheirs(source: string, installation: string | undefined, tenant: string, tenantOf: (installation: string) => Promise<string | null>): Promise<boolean> {
  if (installation === undefined) return source === "token";
  return (await tenantOf(installation)) === tenant;
}

/** The repository an address is of (lowercase owner/name), or none: read one way wherever it is read. */
export function repositoryNamed(url: string | undefined): string {
  const match = url?.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+?)(?:\.git)?$/);
  return match ? match[1].toLowerCase() : "";
}

/**
 * Whether a task is lent a credential of the tenant's for a repository: decided here, by the
 * connector that issues it, from where the task was started (the scope name of its Brain) and,
 * where one person is established to have asked for it, who.
 *
 * Lent in the repository's own conversation (which exists only because GitHub delivered a signed
 * event for it under this tenant's installation), or in a group chat an operator has linked to
 * this very repository. A task started anywhere else can name any repository, so it is lent none
 * and reads only what is public: being in a tenant is not having access to all of its code. One
 * that is allowed nothing ("public") is lent to any task of the tenant's.
 *
 * Looked up each time it is asked, so removing a chat's link stops the lending at once.
 * (Who asked changes nothing yet: it is what a person's own authorisation will be lent by.)
 */
export async function lendsTo(env: Env, task: { scope: string; by?: string }, repo: string, to: "write" | "read" | "public"): Promise<boolean> {
  if (repo === "") return false;
  return to === "public" || (await lentUnder(env, task, repo)) !== undefined;
}

/**
 * Under what a task is lent the tenant's credential for a repository, where it is: "repo" in the
 * repository's own conversation; in a group chat, the very link that lets that chat work on it,
 * by its name (one taken away and made anew is another). Nothing where it is lent none. What a
 * task did under one of these is gone on from only under that same one.
 */
export async function lentUnder(env: Env, task: { scope: string; by?: string }, repo: string): Promise<string | undefined> {
  // (However its name is written: a caller need not have made it lower case. None for no name.)
  const wanted = repo.toLowerCase();
  if (wanted === "") return undefined;
  const [tenant, kind, ...rest] = task.scope.split(":");
  const id = rest.join(":");
  if (kind === "repo") return id.toLowerCase() === wanted ? "repo" : undefined;
  if (kind !== "chat") return undefined;
  const linked = async () => (await registry(env).chatRepos(tenant, id)).find((each) => each.repo === wanted);
  const link = await linked();
  // And the chat has to be one of the organisation's own still: a link is for the people who
  // were in it, and a chat that takes in outsiders afterwards is no longer what was linked.
  const still = link === undefined ? false : await stillInternal(env, tenant, id, link);
  if (link === undefined || still === false) return undefined;
  // Asking about the chat took a moment: the link is the one there is now, read last, and one taken
  // away meanwhile is not answered with. (Known from a moment ago, nothing was waited for.)
  return still === "known" || (await linked())?.version === link.version ? `link:${link.version}` : undefined;
}

/**
 * What was found out a moment ago of whether a chat is still the organisation's own: asked of the
 * chat service once for many lendings close together. Only that it is: that it is not, or could
 * not be found out, is asked again each time. So a chat that takes in an outsider stops being lent
 * to within this long at the latest.
 */
const INTERNAL = new Map<string, number>();
export const INTERNAL_FOR_MS = 30_000;

/**
 * Whether a right found a moment ago is still good to hand a credential over under, said at once
 * with nothing waited for: a chat's link, only while what was found out of the chat is still taken
 * for now, counted from when it was found out (being asked again does not make it newer).
 */
export function knownStill(scope: string, under: string): boolean {
  if (!under.startsWith("link:")) return true;
  const [tenant, , ...rest] = scope.split(":");
  const known = INTERNAL.get(`${tenant}:${rest.join(":")}:${under.slice(5)}`);
  return known !== undefined && Date.now() - known < INTERNAL_FOR_MS;
}

/**
 * Whether a linked chat is still one of the organisation's own, as the chat service says now.
 * A link made with what was verified of the chat (through which app, of which organisation) is
 * held to that: the chat has to be shown to be internal, and where that cannot be found out
 * nothing is lent. One an operator made by hand, of which nothing was verified, is held to what
 * can be asked: a chat app the tenant is reached through has to say that it is in the chat and
 * that nobody from outside is; where none does, nothing is lent for now.
 * And where the link was made for a repository known by GitHub's number, under an installation,
 * that the name still means that repository and the installation still covers it.
 */
async function stillInternal(env: Env, tenant: string, chat: string, link: ChatRepoLink): Promise<false | "known" | "asked"> {
  const key = `${tenant}:${chat}:${link.version}`;
  const known = INTERNAL.get(key);
  if (known !== undefined && Date.now() - known < INTERNAL_FOR_MS) return "known";
  if ((await standsNow(env, tenant, chat, link)) !== "yes") return void INTERNAL.delete(key), false;
  if (INTERNAL.size > 500) INTERNAL.clear();
  INTERNAL.set(key, Date.now());
  return "asked";
}

/**
 * Whether what a link was made on stands right now, asked afresh: the chat is the organisation's
 * own, and (where the link was made for a repository known by GitHub's number, under an
 * installation) the name still means that repository and the installation, still the tenant's,
 * still covers it. "no" only where that was said outright; "unknown" where it could not be found
 * out, which is not a no: whoever asks decides what not knowing means for them.
 */
async function standsNow(env: Env, tenant: string, chat: string, link: ChatRepoLink): Promise<"yes" | "no" | "unknown"> {
  try {
    if (link.app_id && link.tenant_key) {
      // (Through the app it was verified through, for as long as that app is this tenant's.)
      if ((await registry(env).feishuApp(link.app_id))?.tenant !== tenant) return "no";
      const is = chatIs(await chatFactsFor(env, link.app_id, chat), link.tenant_key);
      if (is !== "internal") return is === "external" ? "no" : "unknown";
    } else {
      // Made by hand, with nothing verified of the chat. A tenant that is reached through no chat
      // app has no chat service to ask, and its chats are as its operator set them up. Reached
      // through one or more: one of them has to say, of this chat, that it is in it and that nobody
      // from outside is. Where none says so (not its chat, no answer, or it cannot be asked), that
      // is not known; where one says outright that outsiders are in it, it is not.
      // (Every one is asked, in whatever order: one that says outsiders are in it settles it, whatever another said.)
      const apps = await registry(env).feishuAppsOf(tenant);
      const said = await Promise.all(apps.map((app) => chatFactsFor(env, app, chat).catch(() => undefined)));
      const answered = said.filter((facts) => facts !== undefined && facts.info.status === 200 && facts.info.code === 0);
      if (answered.some((facts) => facts!.info.external === true)) return "no";
      if (apps.length > 0 && !answered.some((facts) => facts!.info.external === false && facts!.member.status === 200 && facts!.member.code === 0 && facts!.member.is_in_chat === true)) return "unknown";
    }
    // The repository the link was made for, where it is known which: a name can come to mean
    // another, and an installation can be given away or stop covering it.
    if (link.repo_id !== null && link.installation) {
      if ((await registry(env).tenantForGithubInstallation(link.installation)) !== tenant) return "no";
      const covered = await covers(env, link.installation, link.repo, link.repo_id);
      if (covered !== true) return covered === false ? "no" : "unknown";
    }
    return "yes";
  } catch {
    return "unknown";
  }
}

/**
 * How a chat stands to a repository right now, asked afresh with nothing remembered: the right it
 * may be lent under (the link, by its name), where there is one and what it was made on stands;
 * "none" where the chat has no link to it; "no" where it has one and what that was made on has
 * been said outright to stand no longer (outsiders in the chat, the name meaning another
 * repository, the installation gone); "unknown" where that could not be found out just now, which
 * is neither.
 */
export async function linkedNow(env: Env, scope: string, repo: string): Promise<{ under: string; since: number; repo_id?: number; installation?: string } | "none" | "no" | "unknown"> {
  const [tenant, kind, ...rest] = scope.split(":");
  const id = rest.join(":");
  if (kind !== "chat") return "none";
  const linked = async () => (await registry(env).chatRepos(tenant, id)).find((each) => each.repo === repo.toLowerCase());
  const link = await linked();
  if (!link) return "none";
  const stands = await standsNow(env, tenant, id, link);
  if (stands !== "yes") return stands;
  return (await linked())?.version === link.version ? { under: `link:${link.version}`, since: link.linked_at, ...(typeof link.repo_id === "number" ? { repo_id: link.repo_id } : {}), ...(typeof link.installation === "string" && link.installation !== "" ? { installation: link.installation } : {}) } : "unknown";
}

/**
 * Whether the right a piece of work came to hold what it holds under (see lentUnder) stands now:
 * for whoever is about to take in what the work came to. Asked afresh, nothing remembered. Throws
 * where that cannot be found out just now: it is to be asked again, not taken for either.
 */
export async function standsUnder(env: Env, scope: string, repo: string, under: string): Promise<"holds" | "gone"> {
  const [tenant, kind, ...rest] = scope.split(":");
  const id = rest.join(":");
  if (under === "repo") return kind === "repo" && id.toLowerCase() === repo.toLowerCase() ? "holds" : "gone";
  if (kind !== "chat" || !under.startsWith("link:")) return "gone";
  const linked = async () => (await registry(env).chatRepos(tenant, id)).find((each) => each.repo === repo.toLowerCase() && each.version === under.slice(5));
  const link = await linked();
  if (!link) return "gone";
  const stands = await standsNow(env, tenant, id, link);
  if (stands === "unknown") throw new Error("whether this chat may still work on that repository could not be found out just now");
  return stands === "yes" && (await linked()) ? "holds" : "gone";
}

/** The App's own identity: a JWT signed with its private key, valid for a few minutes. */
export async function appJwt(appId: string, privateKeyPem: string, now = Date.now()): Promise<string> {
  const key = await crypto.subtle.importKey("pkcs8", pemToPkcs8(privateKeyPem).buffer as ArrayBuffer, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const seconds = Math.floor(now / 1_000);
  // Issued a minute in the past to tolerate clock drift, as GitHub recommends.
  const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({ iat: seconds - 60, exp: seconds + 9 * 60, iss: appId }))}`;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  return `${unsigned}.${base64url(new Uint8Array(signature))}`;
}

/**
 * GitHub hands out the key as PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto only imports PKCS#8.
 * A PKCS#8 key is the PKCS#1 key wrapped in a small fixed header, so wrap it instead of asking
 * operators to convert the file.
 */
export function pemToPkcs8(pem: string): Uint8Array {
  const der = Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "")), (c) => c.charCodeAt(0));
  if (!pem.includes("BEGIN RSA PRIVATE KEY")) return der;
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00]; // rsaEncryption, NULL
  const key = [0x04, ...derLength(der.length), ...der]; // OCTET STRING
  const content = [0x02, 0x01, 0x00, ...algorithm, ...key]; // version 0
  return Uint8Array.from([0x30, ...derLength(content.length), ...content]);
}

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest >>= 8) bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function base64url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
