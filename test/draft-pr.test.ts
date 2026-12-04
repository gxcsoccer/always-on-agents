/**
 * A draft pull request opened and kept up in a person's name (docs/design/draft-prs.zh-CN.md): each step read first and
 * read back after, and done only to the one that is ours, by one rule.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { forward, TRANSITIONS } from "../src/connectors/github-grant";
import { bodyOf, bodyWith, branchHead, differences, draftPull, factsOf, fromBranch, judge, type Ours, owned, patchPull, postPull, readPull, stateOf, whyNot } from "../src/connectors/github-pulls";

const REPO = "acme/core";
const BRANCH = "agent/t1-fix-login";
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const MARK = "<!-- always-on-agent:request:0123456789abcdef0123456789abcdef -->";
const ME = 7;
const held = { token: "ghu_me", account: ME };
/** The check just before writing: holds, unless a test says. */
const yes = async () => true;
const ours = (more: Partial<Ours> = {}): Ours => ({ repo: REPO, branch: BRANCH, base: "main", heads: [A], account: ME, mark: MARK, ...more });

type Pull = { number: number; title: string; body: string; state: "open" | "closed"; merged: boolean; draft: boolean; user: number; head: { ref: string; sha: string; repo: string }; base: string };
/** GitHub, as far as pull requests go. */
const world = {
  pulls: [] as Pull[],
  branches: new Map<string, string>(),
  /** Every write asked of GitHub. */
  writes: [] as { method: string; path: string; body: any }[],
  /** The next writes GitHub takes without the answer coming back. */
  dropAnswers: 0,
  /** Something done on GitHub just after a write is taken (someone else changing it), where a test says. */
  afterWrite: undefined as undefined | ((pull: Pull) => void),
  /** How GitHub answers a creation, where not as usual. */
  createAnswer: undefined as undefined | (() => Response),
};

const describedAs = (pull: Pull) => ({ number: pull.number, html_url: `https://github.com/${REPO}/pull/${pull.number}`, node_id: `PR_${pull.number}`, state: pull.state, merged: pull.merged, draft: pull.draft, title: pull.title, body: pull.body, user: { id: pull.user }, head: { ref: pull.head.ref, sha: pull.head.sha, repo: { full_name: pull.head.repo } }, base: { ref: pull.base } });

beforeEach(() => {
  world.pulls = [];
  world.branches = new Map([[BRANCH, A]]);
  world.writes = [];
  world.dropAnswers = 0;
  world.afterWrite = undefined;
  world.createAnswer = undefined;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const path = url.pathname;
    if (method !== "GET") world.writes.push({ method, path, body });
    const answered = (response: Response, pull?: Pull) => {
      if (pull) world.afterWrite?.(pull);
      if (world.dropAnswers > 0) return (world.dropAnswers--, Promise.reject(new Error("network")));
      return response;
    };
    const ref = /^\/repos\/acme\/core\/git\/ref\/heads\/(.+)$/.exec(path);
    if (ref) {
      const sha = world.branches.get(decodeURIComponent(ref[1]));
      return sha ? Response.json({ ref: `refs/heads/${decodeURIComponent(ref[1])}`, object: { sha } }) : Response.json({ message: "Not Found" }, { status: 404 });
    }
    if (path === "/repos/acme/core/pulls" && method === "GET") {
      const [owner, branch] = (url.searchParams.get("head") ?? "").split(":");
      return Response.json(world.pulls.filter((each) => owner === "acme" && each.head.ref === branch).map(describedAs));
    }
    if (path === "/repos/acme/core/pulls" && method === "POST") {
      if (world.createAnswer) return world.createAnswer();
      const pull: Pull = { number: 40 + world.pulls.length + 1, title: body.title, body: body.body, state: "open", merged: false, draft: body.draft === true, user: ME, head: { ref: body.head, sha: world.branches.get(body.head)!, repo: REPO }, base: body.base };
      world.pulls.push(pull);
      return answered(Response.json(describedAs(pull), { status: 201 }), pull);
    }
    const one = /^\/repos\/acme\/core\/pulls\/(\d+)$/.exec(path);
    const pull = one ? world.pulls.find((each) => each.number === Number(one[1])) : undefined;
    if (one && !pull) return Response.json({ message: "Not Found" }, { status: 404 });
    if (pull && method === "GET") return Response.json(describedAs(pull));
    if (pull && method === "PATCH") {
      if (body.title !== undefined) pull.title = body.title;
      if (body.body !== undefined) pull.body = body.body;
      if (body.state === "closed") pull.state = "closed";
      return answered(Response.json(describedAs(pull)), pull);
    }
    if (path === "/graphql" && method === "POST") {
      const target = world.pulls.find((each) => `PR_${each.number}` === body.variables.id);
      if (!target) return Response.json({ errors: [{ message: "not found" }] });
      target.draft = String(body.query).includes("convertPullRequestToDraft");
      return answered(Response.json({ data: {} }), target);
    }
    throw new Error(`unexpected ${method} ${url.href}`);
  });
});

/** One someone opened by hand, or one of ours already there. */
const there = (more: Partial<Pull> = {}): Pull => {
  const pull: Pull = { number: 40 + world.pulls.length + 1, title: "Fix login", body: bodyWith("Fixes the login page.", MARK), state: "open", merged: false, draft: true, user: ME, head: { ref: BRANCH, sha: A, repo: REPO }, base: "main", ...more };
  world.pulls.push(pull);
  return pull;
};

describe("the text it is opened with", () => {
  it("ends with where it came from and its mark, naming nothing that made it; and what was asked is read back out of it", () => {
    const text = bodyWith("Fixes the login page.\n", MARK);
    expect(text).toBe(`Fixes the login page.\n\n---\nOpened as a draft from a conversation, at its author's request.\n${MARK}`);
    expect(bodyOf(text, MARK)).toBe("Fixes the login page.");
    expect(bodyOf("written by hand", MARK)).toBe("written by hand");
  });
});

describe("the one confirmation, for every way a step is looked at again", () => {
  const facts = (more: Partial<Pull> = {}) => factsOf(describedAs({ number: 41, title: "Fix login", body: bodyWith("Fixes it.", MARK), state: "open", merged: false, draft: true, user: ME, head: { ref: BRANCH, sha: A, repo: REPO }, base: "main", ...more }))!;
  const planned = stateOf(facts());

  it("matches a draft receipt only to its full commit in one object format", () => {
    const sha = "a".repeat(64);
    const pull = facts({ head: { ref: BRANCH, sha, repo: REPO } });
    expect(owned(pull, ours({ heads: [sha] }))).toBeUndefined();
    expect(owned(pull, ours({ heads: [sha.slice(0, 40)] }))).toBe("moved");
    expect(owned(pull, ours({ heads: [A, sha] }))).toBe("moved");
  });
  it("is confirmed only where the whole of what was planned is so: title, text, draft, open or closed, base; at a head the work pushed", () => {
    expect(judge(facts(), ours(), planned, undefined, false)).toBe("confirmed");
    for (const more of [{ title: "Other" }, { body: bodyWith("Other.", MARK) }, { draft: false }, { state: "closed" as const }, { base: "release" }]) expect(judge(facts(more), ours(), planned, undefined, false)).toBe("differs");
    // Not the work's at all (another's, unmarked, another head): differs, whatever it says.
    expect(judge(facts({ user: 9 }), ours(), planned, undefined, false)).toBe("differs");
    expect(judge(facts({ head: { ref: BRANCH, sha: C, repo: REPO } }), ours(), planned, undefined, false)).toBe("differs");
    expect(owned(facts({ head: { ref: BRANCH, sha: C, repo: REPO } }), ours())).toBe("moved");
  });

  it("takes one seen as it was before for not written only once the write can no longer land; until then it is not known", () => {
    const before = stateOf(facts({ title: "Before" }));
    expect(judge(facts({ title: "Before" }), ours(), planned, before, true)).toBeUndefined();
    expect(judge(facts({ title: "Before" }), ours(), planned, before, false)).toBe("not_written");
    // Neither before nor as planned: differs.
    expect(judge(facts({ title: "Third" }), ours(), planned, before, false)).toBe("differs");
    expect(differences(stateOf(facts({ title: "Third" })), planned)).toEqual(["title"]);
  });
});

describe("the moves a step makes, and no others", () => {
  it("is the table, all of it", () => {
    expect(TRANSITIONS).toEqual({
      planned: ["maybe_sent", "refused", "confirmed"],
      maybe_sent: ["confirmed", "differs", "unconfirmed", "refused", "presumed_unwritten", "uncertain"],
      unconfirmed: ["confirmed", "differs", "presumed_unwritten", "uncertain"],
      confirmed: [],
      differs: [],
      refused: [],
      presumed_unwritten: [],
      uncertain: [],
    });
    // GitHub's refusal is said only by GitHub: a step sent and not heard of is never taken for it, only presumed.
    expect(forward("unconfirmed", "refused")).toBe(false);
    const logs = Object.keys(TRANSITIONS) as (keyof typeof TRANSITIONS)[];
    for (const from of logs) for (const to of logs) expect(forward(from, to)).toBe(from === to || TRANSITIONS[from].includes(to));
    // Never back to planned, never out of an end.
    expect(forward("maybe_sent", "planned")).toBe(false);
    expect(forward("unconfirmed", "maybe_sent")).toBe(false);
    expect(forward("refused", "confirmed")).toBe(false);
    expect(forward("differs", "confirmed")).toBe(false);
  });
});

describe("what GitHub says to each write, before anything is read back", () => {
  it("is taken, refused outright, or not known", async () => {
    expect(await postPull(held, ours(), { title: "Fix login", body: bodyWith("Fixes it.", MARK), draft: true, state: "open", base: "main" })).toMatchObject({ state: "accepted", pull: { number: 41, draft: true } });
    expect(world.writes.at(-1)).toEqual({ method: "POST", path: "/repos/acme/core/pulls", body: { title: "Fix login", body: bodyWith("Fixes it.", MARK), head: BRANCH, base: "main", draft: true } });
    world.createAnswer = () => Response.json({ message: "Validation Failed", errors: [{ message: "No commits between main and agent/t1-fix-login" }] }, { status: 422 });
    expect(await postPull(held, ours(), { title: "x", body: "y", draft: true, state: "open", base: "main" })).toEqual({ state: "refused", why: "not_accepted", detail: "Validation Failed; No commits between main and agent/t1-fix-login" });
    world.createAnswer = undefined;
    world.dropAnswers = 1;
    expect(await patchPull(held, REPO, 41, { title: "t", body: "b" })).toEqual({ state: "unknown" });
    expect(await draftPull(held, "PR_41", false)).toEqual({ state: "accepted" });
    expect(world.writes.at(-1)!.body.query).toContain("markPullRequestReadyForReview");
    expect(await draftPull(held, "PR_nothing", true)).toEqual({ state: "failed" });
  });

  it("finds the one carrying the line's mark, and any other open from the branch", async () => {
    expect(await fromBranch(held, ours())).toEqual({});
    there({ body: "by hand" });
    expect(await fromBranch(held, ours())).toMatchObject({ other: { number: 41 } });
    there({ state: "closed" });
    expect(await fromBranch(held, ours())).toMatchObject({ marked: { number: 42, state: "closed" }, other: { number: 41 } });
    expect(await readPull(held, REPO, 42)).toMatchObject({ number: 42 });
    expect(await readPull(held, REPO, 99)).toBe("unknown");
    expect(whyNot((await readPull(held, REPO, 42)) as any, ours())).toBe("closed");
  });

  it("says where a branch is: the commit GitHub says; none where there is no such branch", async () => {
    expect(await branchHead(held, REPO, BRANCH)).toBe(A);
    expect(await branchHead(held, REPO, "agent/nothing")).toBeNull();
  });
});
