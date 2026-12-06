import { throttledWrite } from "./github-rate-limit";
import type { Env } from "../env";
import { isCommitId } from "../git-object-id";
import { githubFetch } from "./github-call";
import type { OperationRequest, GitHubOperation } from "./github-operation";
import type { OperationReceipt, SendAttempt, WriteTicket } from "./github-approved-write";
import { getWith, type Get } from "./github-reviewers";

type Signed = Extract<GitHubOperation, { kind: "signed" }>;
export interface SignedInput {
  branch: { repositoryNameWithOwner: string; branchName: string };
  expectedHeadOid: string;
  message: { headline: string; body: string };
  fileChanges: { additions: { path: string; contents: string }[]; deletions: { path: string }[] };
}
const document =
  "mutation SignedCommit($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";
const shape =
  /^mutation(?:\s+([_A-Za-z][_0-9A-Za-z]*))?\s*\(\s*\$input\s*:\s*CreateCommitOnBranchInput\s*!\s*\)\s*\{\s*createCommitOnBranch\s*\(\s*input\s*:\s*\$input\s*\)\s*\{\s*commit\s*\{\s*oid\s*\}\s*\}\s*\}\s*$/;
const obj = (v: unknown): Record<string, any> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, any>) : undefined;
const keys = (v: unknown, allowed: string[]) =>
  !!obj(v) && Object.keys(v as object).every((key) => allowed.includes(key));
const validPath = (v: unknown): v is string =>
  typeof v === "string" &&
  !!v &&
  !/[\\\x00-\x1f\x7f]/.test(v) &&
  v.split("/").every((p) => !!p && ![".", "..", ".git"].includes(p.toLowerCase()));
function bytes(base64: string) {
  try {
    const raw = atob(base64);
    return btoa(raw) === base64 ? Uint8Array.from(raw, (c) => c.charCodeAt(0)) : undefined;
  } catch {
    return undefined;
  }
}
const digest = async (value: Uint8Array<ArrayBuffer>) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", value))]
    .map((n) => n.toString(16).padStart(2, "0"))
    .join("");
export function signedInput(envelope: unknown): SignedInput | undefined {
  const e = obj(envelope);
  if (!e || typeof e.query !== "string" || !keys(e, ["query", "variables", "operationName"]))
    return;
  const parsed = shape.exec(e.query.trim());
  if (
    !parsed ||
    (e.operationName != null && e.operationName !== parsed[1]) ||
    !keys(e.variables, ["input"])
  )
    return;
  const i = obj(e.variables.input);
  if (
    !i ||
    !keys(i, ["branch", "expectedHeadOid", "message", "fileChanges"]) ||
    !keys(i.branch, ["repositoryNameWithOwner", "branchName"]) ||
    !keys(i.message, ["headline", "body"]) ||
    !keys(i.fileChanges, ["additions", "deletions"])
  )
    return;
  const { repositoryNameWithOwner: repo, branchName } = i.branch,
    { headline, body = "" } = i.message;
  if (
    typeof repo !== "string" ||
    !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
    typeof branchName !== "string" ||
    !validPath(branchName) ||
    !isCommitId(i.expectedHeadOid) ||
    typeof headline !== "string" ||
    !headline.trim() ||
    /[\r\n\0]/.test(headline) ||
    typeof body !== "string" ||
    /\0/.test(body)
  )
    return;
  // The controller supplies the verified requester's trailer when available.
  if (/^\s*co-authored-by\s*:/im.test(headline + "\n" + body)) return;
  const { additions = [], deletions = [] } = i.fileChanges;
  if (!Array.isArray(additions) || !Array.isArray(deletions)) return;
  const paths = new Set<string>();
  for (const [list, add] of [
    [additions, true],
    [deletions, false],
  ] as const)
    for (const f of list) {
      if (
        !keys(f, add ? ["path", "contents"] : ["path"]) ||
        !validPath(f.path) ||
        paths.has(f.path) ||
        (add && (typeof f.contents !== "string" || !bytes(f.contents)))
      )
        return;
      paths.add(f.path);
    }
  const prefixes = [...paths].map((path) => path + "/").sort();
  if (!prefixes.length || prefixes.some((p, i) => i > 0 && p.startsWith(prefixes[i - 1]!))) return;
  const sorted = <T extends { path: string }>(a: T[]) =>
    a.slice().sort((x, y) => (x.path < y.path ? -1 : 1));
  return {
    branch: { repositoryNameWithOwner: repo.toLowerCase(), branchName },
    expectedHeadOid: i.expectedHeadOid,
    message: { headline, body },
    fileChanges: { additions: sorted(additions), deletions: sorted(deletions) },
  };
}

async function read(get: Get, path: string) {
  const res = await get(path);
  return res !== "unreachable" && res.status === 200 ? obj(res.body) : undefined;
}
const refPath = (repo: string, ref: string) =>
  "/repos/" + repo + "/git/ref/" + ref.slice(5).split("/").map(encodeURIComponent).join("/");
async function branchHead(get: Get, repo: string, ref: string) {
  const row = await read(get, refPath(repo, ref));
  return row?.ref === ref && row.object?.type === "commit" && isCommitId(row.object.sha)
    ? (row.object.sha as string)
    : undefined;
}
async function identity(get: Get, repo: string, id: number) {
  const row = await read(get, "/repos/" + repo);
  return row?.id === id && row.full_name?.toLowerCase() === repo;
}
async function pullMatches(
  get: Get,
  repo: string,
  id: number,
  number: number,
  branch: string,
  head: string,
) {
  if (!number) return true;
  const row = await read(get, "/repos/" + repo + "/pulls/" + number);
  return (
    row?.number === number &&
    row.state === "open" &&
    row.head?.repo?.id === id &&
    row.base?.repo?.id === id &&
    row.head?.ref === branch &&
    row.head?.sha === head
  );
}
type Entry = { sha: string; mode: string; type: string };
const regular = (e: Entry) => e.type === "blob" && ["100644", "100755"].includes(e.mode);
async function commitAt(get: Get, repo: string, oid: string) {
  const commit = await read(get, "/repos/" + repo + "/git/commits/" + oid);
  return commit?.sha === oid && isCommitId(commit.tree?.sha, oid.length) ? commit : undefined;
}

/** Read just the affected Git trees, skipping subtrees with an identical object ID. */
function repositoryTrees(get: Get, repo: string, width: number) {
  const cache = new Map<string, Map<string, Entry>>();
  async function directory(oid: string): Promise<Map<string, Entry> | undefined> {
    const known = cache.get(oid);
    if (known) return known;
    const tree = await read(get, "/repos/" + repo + "/git/trees/" + oid);
    if (!tree || tree.sha !== oid || tree.truncated !== false || !Array.isArray(tree.tree)) return;
    const entries = new Map<string, Entry>();
    for (const it of tree.tree) {
      if (
        typeof it?.path !== "string" ||
        !it.path ||
        it.path.includes("/") ||
        !isCommitId(it.sha, width) ||
        typeof it.mode !== "string" ||
        typeof it.type !== "string" ||
        entries.has(it.path)
      )
        return;
      entries.set(it.path, it);
    }
    cache.set(oid, entries);
    return entries;
  }
  async function file(root: string, path: string): Promise<Entry | null | undefined> {
    const parts = path.split("/");
    let oid = root;
    for (const [i, part] of parts.entries()) {
      const entries = await directory(oid);
      if (!entries) return;
      const entry = entries.get(part);
      if (!entry) return null;
      if (i === parts.length - 1) return entry;
      if (entry.type !== "tree") return;
      oid = entry.sha;
    }
  }
  return { directory, file };
}

export async function freezeSigned(
  get: Get,
  repoId: number,
  number: number,
  input: SignedInput,
): Promise<Signed | undefined> {
  const { repositoryNameWithOwner: repo, branchName } = input.branch,
    head = input.expectedHeadOid,
    ref = "refs/heads/" + branchName;
  if (
    !(await identity(get, repo, repoId)) ||
    (await branchHead(get, repo, ref)) !== head ||
    !(await pullMatches(get, repo, repoId, number, branchName, head))
  )
    return;
  const old = await commitAt(get, repo, head);
  if (!old) return;
  const trees = repositoryTrees(get, repo, head.length);
  const files: Signed["files"] = [];
  for (const f of input.fileChanges.additions) {
    const b = bytes(f.contents),
      before = await trees.file(old.tree.sha, f.path);
    if (!b || before === undefined || (before && !regular(before))) return;
    files.push({ path: f.path, action: before ? "modify" : "add", digest: await digest(b) });
  }
  for (const f of input.fileChanges.deletions) {
    const before = await trees.file(old.tree.sha, f.path);
    if (!before || !regular(before)) return;
    files.push({ path: f.path, action: "delete", digest: null });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : 1));
  return {
    kind: "signed",
    ref,
    head,
    title: input.message.headline,
    message: input.message.body,
    files,
  };
}

export async function signedPayload(
  env: Env,
  r: OperationRequest,
): Promise<SignedInput | undefined> {
  return r.op.kind === "signed" && r.origin.task
    ? env.TASKS.getByName(r.origin.task).approvedSignedInput(r)
    : undefined;
}

export async function signedStands(get: Get, r: OperationRequest, input: SignedInput | undefined) {
  if (!input || r.op.kind !== "signed" || r.repo !== input.branch.repositoryNameWithOwner)
    return false;
  const frozen = await freezeSigned(get, r.repoId, r.number, input);
  return !!frozen && JSON.stringify(frozen) === JSON.stringify(r.op);
}

export async function signedReadback(
  get: Get,
  r: OperationRequest,
  t: WriteTicket,
  returned?: string,
): Promise<OperationReceipt> {
  const op = r.op,
    unknown: OperationReceipt = {
      state: "unknown",
      why: "could not confirm the signed commit and approved changes",
    };
  if (op.kind !== "signed" || !(await identity(get, r.repo, r.repoId))) return unknown;
  const at = await branchHead(get, r.repo, op.ref);
  if (!isCommitId(at, op.head.length) || at === op.head || (returned && at !== returned))
    return unknown;
  const next = await commitAt(get, r.repo, at);
  if (
    !next ||
    next.parents?.length !== 1 ||
    next.parents[0].sha !== op.head ||
    next.message !== [op.title, op.message].filter(Boolean).join("\n\n")
  )
    return unknown;
  const old = await commitAt(get, r.repo, op.head);
  if (!old) return unknown;
  const trees = repositoryTrees(get, r.repo, at.length);
  const changes = new Map<string, { before?: Entry; after?: Entry }>();
  const pending: [string, string | undefined, string | undefined][] = [
    ["", old.tree.sha, next.tree.sha],
  ];
  while (pending.length) {
    const [prefix, from, to] = pending.pop()!;
    if (from === to) continue;
    const prev = from ? await trees.directory(from) : new Map<string, Entry>();
    const curr = to ? await trees.directory(to) : new Map<string, Entry>();
    if (!prev || !curr) return unknown;
    for (const key of new Set([...prev.keys(), ...curr.keys()])) {
      const before = prev.get(key),
        after = curr.get(key),
        path = prefix + key;
      if (
        before?.sha === after?.sha &&
        before?.mode === after?.mode &&
        before?.type === after?.type
      )
        continue;
      if (before?.type === "tree" || after?.type === "tree") {
        if (
          (before && before.type !== "tree") ||
          (after && after.type !== "tree") ||
          !op.files.some((f) => f.path.startsWith(path + "/"))
        )
          return unknown;
        pending.push([path + "/", before?.sha, after?.sha]);
      } else {
        if (!op.files.some((f) => f.path === path)) return unknown;
        changes.set(path, { before, after });
      }
    }
  }
  if (changes.size !== op.files.length) return unknown;
  for (const f of op.files) {
    const change = changes.get(f.path);
    if (!change) return unknown;
    const { before, after } = change;
    if (f.action === "delete") {
      if (!before || !regular(before) || after) return unknown;
      continue;
    }
    if (
      !after ||
      !regular(after) ||
      (f.action === "add"
        ? !!before || after.mode !== "100644"
        : !before || after.mode !== before.mode)
    )
      return unknown;
    const blob = await read(get, "/repos/" + r.repo + "/git/blobs/" + after.sha);
    if (blob?.sha !== after.sha || blob.encoding !== "base64" || typeof blob.content !== "string")
      return unknown;
    const b = bytes(blob.content.replace(/[\r\n]/g, ""));
    if (!b || b.length !== blob.size || (await digest(b)) !== f.digest) return unknown;
  }
  const flag = next.verification?.verified;
  return {
    state: returned ? "done" : "reached",
    why: returned
      ? "GitHub returned this commit and its parent and changes match"
      : "matching commit is on the branch; send attribution is unknown",
    oid: at,
    signature: flag === true ? "verified" : flag === false ? "unverified" : "unknown",
  };
}

export async function sendSigned(
  token: string,
  r: OperationRequest,
  t: WriteTicket,
  input: SignedInput,
  stillLive?: () => Promise<boolean>,
  accepted?: () => void,
): Promise<SendAttempt> {
  const get = getWith(token);
  if (
    !(await signedStands(get, r, input)) ||
    (stillLive && !(await stillLive())) ||
    Date.now() >= t.until
  )
    return { state: "not_sent", why: "the approved commit, branch or grant changed" };
  try {
    const response = await githubFetch(
      "https://api.github.com/graphql",
      {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(15000),
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          "user-agent": "always-on-agent",
        },
        body: JSON.stringify({ query: document, variables: { input } }),
      },
      { entry: "sandbox", credential: t.credential },
    );
    const data = await response.json().catch(() => null) as any;
    const throttle = throttledWrite(response, data);
    if (throttle) return throttle;
    if ([400, 401, 403, 404, 409, 422].includes(response.status))
      return { state: "refused", why: "GitHub refused the commit", status: response.status };
    const oid = data?.data?.createCommitOnBranch?.commit?.oid;
    if (response.ok && !data?.errors && r.op.kind === "signed" && isCommitId(oid, r.op.head.length)) {
      accepted?.();
      return signedReadback(get, r, t, oid);
    }
    if (
      response.ok &&
      data?.data?.createCommitOnBranch === null &&
      Array.isArray(data.errors) &&
      data.errors.length &&
      data.errors.every((e: any) =>
        ["FORBIDDEN", "NOT_FOUND", "UNPROCESSABLE", "CONFLICT"].includes(e?.type),
      )
    )
      return { state: "refused", why: "GitHub refused the commit", status: response.status };
  } catch {}
  return signedReadback(get, r, t);
}
