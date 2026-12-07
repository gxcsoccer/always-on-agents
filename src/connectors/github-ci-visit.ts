import type { Env } from "../env";
import { registry, type CiTicket } from "../registry";
import { scopeName } from "../events";
import { page, redirectUri, repositoryOf, setUp, hex } from "./github-grant";
import { random, challengeOf } from "./feishu-grant";
import { openForVisit, sealForVisit, giveBack } from "./link-token";
import { getWith } from "./github-reviewers";
import { ciRepairRollout } from "./github-ci-config";
import { ciPull } from "./github-ci-events";
import { guidanceEnabled } from "./github-capabilities";
import { CI_SOURCES, guidanceSummary } from "./github-guidance";

const name = /^[A-Za-z0-9_-]{43}$/;
export const CI_STATE = /^ci\.([A-Za-z0-9_-]{43})$/;
const gone = () => page("无法打开", "请回到原对话重新发起。", 403);
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => "&#" + c.charCodeAt(0) + ";");
const cookie = (id: string) => "__Host-aoa-ci-" + id;
const browser = async (req: Request, id: string) =>
  hex(
    (req.headers.get("cookie") ?? "")
      .split(/;\s*/)
      .find((p) => p.startsWith(cookie(id) + "="))
      ?.slice(cookie(id).length + 1) ?? "",
  );
export const ticketUrl = (env: Env, id: string) =>
  redirectUri(env) ? env.PUBLIC_ORIGIN!.replace(/\/+$/, "") + "/v1/github/ci/" + id : undefined;

function enabled(env: Env, ticket: CiTicket) {
  return ciRepairRollout(env, ticket.tenant, ticket.repo, ticket.repoId)?.epoch === ticket.epoch;
}

export async function ciVisitPage(env: Env, id: string, login: boolean) {
  if (!name.test(id) || !setUp(env)) return gone();
  const ticket = await registry(env).ciTicket(id);
  if (!ticket || !enabled(env, ticket.spec)) return gone();
  if (!login)
    return page(
      "查看 CI 跟进",
      "用 GitHub 登录以核验当前访问权限。",
      200,
      '<form method="post" action="/v1/github/ci/' + id + '/login"><button>用 GitHub 登录</button></form>',
    );
  const visit = random(32),
    word = random(32),
    verifier = random(48);
  if (!(await registry(env).ciVisit(visit, id, await hex(word), verifier))) return gone();
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!,
    redirect_uri: redirectUri(env)!,
    state: "ci." + visit,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: "S256",
  });
  return new Response(null, {
    status: 303,
    headers: {
      location: "https://github.com/login/oauth/authorize?" + params,
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "set-cookie": cookie(visit) + "=" + word + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=600",
    },
  });
}

async function access(env: Env, t: CiTicket, token: string) {
  if (!enabled(env, t) || (await registry(env).feishuApp(t.dest.app))?.tenant !== t.tenant) return;
  const meta = await repositoryOf(env, t.tenant, t.repo, "cover");
  if (typeof meta !== "object" || meta.id !== t.repoId || !meta.installation) return;
  const get = getWith(token),
    base = "/repos/" + t.repo;
  const repo = await get(base);
  if (repo === "unreachable" || repo.status !== 200 || (repo.body as { id?: number })?.id !== t.repoId) return;
  const result = await get(base + "/pulls/" + t.number);
  const pr = result !== "unreachable" && result.status === 200 ? ciPull(result.body, t.repoId) : undefined;
  return pr?.number === t.number ? { ...pr, installation: meta.installation } : undefined;
}

export async function ciCallback(req: Request, env: Env) {
  const params = new URL(req.url).searchParams;
  const id = CI_STATE.exec(params.get("state") ?? "")?.[1],
    code = params.get("code") ?? "";
  if (!id || !setUp(env) || !/^[\w-]{1,512}$/.test(code)) return gone();
  const reg = registry(env),
    who = await browser(req, id),
    exchange = await reg.ciVisitExchange(id, who);
  if (!exchange) return gone();
  const ticket = await reg.ciTicket(exchange.ticket);
  if (!ticket || !enabled(env, ticket.spec)) return gone();
  const answer = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    redirect: "manual",
    headers: { accept: "application/json" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID!,
      client_secret: env.GITHUB_CLIENT_SECRET!,
      redirect_uri: redirectUri(env)!,
      code,
      code_verifier: exchange.verifier,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const token = answer.ok ? ((await answer.json()) as { access_token?: string }).access_token : undefined;
  if (!token) return gone();
  const confirm = random(32);
  try {
    if (!(await reg.ciVisitHold(id, who, await sealForVisit(env, id, token), confirm))) return gone();
  } catch {
    await giveBack(env, token);
    return gone();
  }
  const t = ticket.spec;
  const current = await access(env, t, token);
  if (!current) {
    await reg.finishCiVisit(id);
    return gone();
  }
  if (ticket.confirmed) {
    const scope = await env.BRAIN.getByName(scopeName({ tenant: t.tenant, kind: "repo", id: t.repo })).ciStatus(
      t.repoId,
      t.epoch,
      t.number,
      current.head,
    );
    await reg.finishCiVisit(id);
    return page(
      "CI 跟进",
      esc(t.repo) + " #" + t.number + " · " + esc(scope ?? "等待检查"),
      200,
      '<a href="https://github.com/' + esc(t.repo) + "/pull/" + t.number + '">查看 PR</a>',
    );
  }
  return page(
    "确认交办",
    "本服务将读取 " + esc(t.repo) + " 的 PR #" + t.number + " 的 CI 和代码，并可在 PR 上评论。原私聊只收到通用提示。",
    200,
    '<form method="post" action="/v1/github/ci/confirm"><input type="hidden" name="visit" value="' +
      id +
      '"><input type="hidden" name="confirm" value="' +
      confirm +
      '"><button>确认交办</button></form>',
  );
}

export async function ciConfirm(req: Request, env: Env) {
  const data = await req.formData(),
    id = String(data.get("visit")),
    confirm = String(data.get("confirm"));
  if (!name.test(id) || !name.test(confirm) || !setUp(env)) return gone();
  const reg = registry(env),
    who = await browser(req, id),
    proof = await reg.ciVisitProof(id, who, confirm);
  if (!proof) return gone();
  const ticket = await reg.ciTicket(proof.ticket);
  if (!ticket) return gone();
  const t = ticket.spec,
    pr = await access(env, t, await openForVisit(env, id, proof.token));
  if (!pr || (await env.BRAIN.getByName(scopeName({ tenant: t.tenant, kind: "repo", id: t.repo })).ciStopped(t.repoId, t.number))) {
    await reg.finishCiVisit(id);
    return gone();
  }
  const target = { tenant: t.tenant, repo: t.repo, id: t.repoId, installation: pr.installation };
  const results = guidanceEnabled(env) ? await reg.githubSetupFor(target, [...CI_SOURCES], t.dest) : undefined;
  if (!(await reg.confirmCiHandover(id, who, confirm, results && { installation: pr.installation, results }))) return gone();
  await env.BRAIN.getByName(scopeName({ tenant: t.tenant, kind: "repo", id: t.repo })).ciPullChanged(t.repoId, t.number, pr.head, true);
  return page("已交办", "进展可在此处用 GitHub 登录查看。" + (results ? guidanceSummary(results, true) : ""));
}
