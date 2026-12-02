/**
 * A draft pull request opened and kept up in a person's name (docs/design/draft-prs.zh-CN.md): each step read first and
 * read back after, and done only to the one that is ours, by one rule.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { bodyOf, bodyWith, branchHead, closePull, createPull, editPull, findOurs, type Ours, setDraft, whyNot } from "../src/connectors/github-pulls";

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
    expect(text).not.toMatch(/cli_|bot|app_id/i);
    expect(bodyOf(text, MARK)).toBe("Fixes the login page.");
    expect(bodyOf("written by hand", MARK)).toBe("written by hand");
  });
});

describe("opening it", () => {
  it("opens it as a draft from the work's branch, whatever was asked, and reads it back", async () => {
    const done = await createPull(held, ours(), "Fix login", bodyWith("Fixes it.", MARK), yes);
    expect(done).toMatchObject({ state: "done", check: "confirmed", pull: { number: 41, draft: true, head: { ref: BRANCH, sha: A } } });
    expect(done).not.toHaveProperty("differs");
    expect(world.writes).toEqual([{ method: "POST", path: "/repos/acme/core/pulls", body: { title: "Fix login", body: bodyWith("Fixes it.", MARK), head: BRANCH, base: "main", draft: true } }]);
  });

  it("says where what was read back is not what was written (someone changed it just then)", async () => {
    world.afterWrite = (pull) => (pull.title = "Someone else's title");
    expect(await createPull(held, ours(), "Fix login", bodyWith("Fixes it.", MARK), yes)).toMatchObject({ state: "done", check: "differs", differs: ["title"] });
  });

  it("is not known where no answer came back; and is found again, by its mark, as the one opened, and opened only once", async () => {
    world.dropAnswers = 1;
    expect(await createPull(held, ours(), "Fix login", bodyWith("Fixes it.", MARK), yes)).toEqual({ state: "unknown", sent: true });
    expect(await findOurs(held, ours())).toMatchObject({ state: "done", already: true, pull: { number: 41 } });
    expect(world.writes.filter((each) => each.method === "POST")).toHaveLength(1);
  });

  it("finds nothing of its own where there is nothing; GitHub's refusal is said with GitHub's words", async () => {
    expect(await findOurs(held, ours())).toBe("none");
    world.createAnswer = () => Response.json({ message: "Validation Failed", errors: [{ message: "No commits between main and agent/t1-fix-login" }] }, { status: 422 });
    expect(await createPull(held, ours(), "Fix login", bodyWith("Fixes it.", MARK), yes)).toEqual({ state: "refused", why: "not_accepted", detail: "Validation Failed; No commits between main and agent/t1-fix-login" });
  });

  it("takes back as its own only one that is ours by every count; any other is not taken, and why is said", async () => {
    // Opened by someone else (another account), with the mark copied: not ours.
    there({ user: 9 });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "author" });
    world.pulls = [];
    // The same head, into another base.
    there({ base: "release" });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "base" });
    world.pulls = [];
    there({ state: "closed" });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "closed" });
    world.pulls = [];
    there({ state: "closed", merged: true });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "merged" });
    world.pulls = [];
    // The branch pushed to by someone else since the work pushed it.
    there({ head: { ref: BRANCH, sha: C, repo: REPO } });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "moved" });
    world.pulls = [];
    // Another opening's (another mark): not this one; and one is open from the branch, so none is opened beside it.
    there({ body: "by hand" });
    expect(await findOurs(held, ours())).toMatchObject({ state: "refused", why: "taken", pull: { number: 41 } });
    // Ours by every count: that one.
    world.pulls = [];
    there();
    expect(await findOurs(held, ours())).toMatchObject({ state: "done", already: true, pull: { number: 41 } });
  });
});

describe("one rule of what is ours, for every step after", () => {
  it("is by who opened it, its mark, its branch, its base, that it is open, and that its head is a commit the work pushed", () => {
    const facts = { number: 1, url: "u", node_id: "n", state: "open" as const, merged: false, draft: true, title: "t", body: bodyWith("x", MARK), author: ME, head: { repo: REPO, ref: BRANCH, sha: A }, base: "main" };
    expect(whyNot(facts, ours())).toBeUndefined();
    expect(whyNot({ ...facts, head: { ...facts.head, sha: B } }, ours({ heads: [A, B] }))).toBeUndefined();
    expect(whyNot({ ...facts, head: { ...facts.head, sha: B } }, ours())).toBe("moved");
    expect(whyNot({ ...facts, head: { ...facts.head, repo: "fork/core" } }, ours())).toBe("branch");
  });
});

describe("updating it", () => {
  const to = { title: "Fix login (v2)", body: bodyWith("Fixes it, and the redirect.", MARK) };

  it("reads first, keeps what it was, writes, and reads back", async () => {
    const pull = there();
    const kept: unknown[] = [];
    expect(await editPull(held, ours(), pull.number, to, undefined, async (from) => void kept.push(from), yes)).toMatchObject({ state: "done", pull: { title: "Fix login (v2)" } });
    expect(kept).toEqual([{ title: "Fix login", body: bodyWith("Fixes the login page.", MARK) }]);
    expect(world.writes).toEqual([{ method: "PATCH", path: `/repos/acme/core/pulls/${pull.number}`, body: to }]);
  });

  it("tried again: already as asked, nothing is written; as it was, it is written; anything else, someone changed it, and nothing is", async () => {
    const pull = there();
    const from = { title: pull.title, body: pull.body };
    const keep = async () => {};
    pull.title = to.title;
    pull.body = to.body;
    expect(await editPull(held, ours(), pull.number, to, from, keep, yes)).toMatchObject({ state: "done", already: true });
    pull.title = from.title;
    pull.body = from.body;
    expect(await editPull(held, ours(), pull.number, to, from, keep, yes)).toMatchObject({ state: "done" });
    pull.title = "A maintainer's title";
    pull.body = to.body;
    expect(await editPull(held, ours(), pull.number, { title: "Again", body: to.body }, to, keep, yes)).toMatchObject({ state: "refused", why: "changed", detail: "title" });
    expect(pull.title).toBe("A maintainer's title");
  });

  it("is not done where it is not ours any more: its base changed, someone pushed to it, it was closed", async () => {
    const keep = async () => {};
    const rebased = there({ base: "release" });
    expect(await editPull(held, ours(), rebased.number, to, undefined, keep, yes)).toMatchObject({ state: "refused", why: "base" });
    const pushed = there({ head: { ref: BRANCH, sha: C, repo: REPO } });
    expect(await editPull(held, ours(), pushed.number, to, undefined, keep, yes)).toMatchObject({ state: "refused", why: "moved" });
    const closed = there({ state: "closed" });
    expect(await editPull(held, ours(), closed.number, to, undefined, keep, yes)).toMatchObject({ state: "refused", why: "closed" });
    expect(world.writes).toEqual([]);
  });

  it("taken back is the same the other way round: written back only from what was written", async () => {
    const pull = there();
    const from = { title: pull.title, body: pull.body };
    await editPull(held, ours(), pull.number, to, undefined, async () => {}, yes);
    expect(await editPull(held, ours(), pull.number, from, to, async () => {}, yes)).toMatchObject({ state: "done" });
    expect(pull.title).toBe("Fix login");
    // Changed since by a maintainer: not taken back over what they wrote.
    await editPull(held, ours(), pull.number, to, undefined, async () => {}, yes);
    pull.body = bodyWith("A maintainer rewrote this.", MARK);
    expect(await editPull(held, ours(), pull.number, from, to, async () => {}, yes)).toMatchObject({ state: "refused", why: "changed", detail: "body" });
    expect(pull.body).toBe(bodyWith("A maintainer rewrote this.", MARK));
  });
});

describe("marking it ready, and back to a draft", () => {
  it("marks it ready where it is ours, and back to a draft as its taking back; already so, nothing is asked", async () => {
    const pull = there();
    expect(await setDraft(held, ours(), pull.number, false, yes)).toMatchObject({ state: "done", pull: { draft: false } });
    expect(world.writes.at(-1)).toMatchObject({ method: "POST", path: "/graphql", body: { query: expect.stringContaining("markPullRequestReadyForReview"), variables: { id: `PR_${pull.number}` } } });
    expect(await setDraft(held, ours(), pull.number, false, yes)).toMatchObject({ state: "done", already: true });
    expect(await setDraft(held, ours(), pull.number, true, yes)).toMatchObject({ state: "done", pull: { draft: true } });
    expect(world.writes.at(-1)!.body.query).toContain("convertPullRequestToDraft");
    expect(world.writes).toHaveLength(2);
  });

  it("is not done where someone else pushed to it", async () => {
    const pull = there({ head: { ref: BRANCH, sha: C, repo: REPO } });
    expect(await setDraft(held, ours(), pull.number, false, yes)).toMatchObject({ state: "refused", why: "moved" });
    expect(world.writes).toEqual([]);
  });
});

describe("taking back its opening", () => {
  it("closes it where it is ours; closed already, it is done", async () => {
    const pull = there();
    expect(await closePull(held, ours(), pull.number, yes)).toMatchObject({ state: "done", pull: { state: "closed" } });
    expect(await closePull(held, ours(), pull.number, yes)).toMatchObject({ state: "done", already: true });
    expect(world.writes).toHaveLength(1);
  });

  it("leaves it open where a maintainer has pushed a commit of their own to it, though the title and text are as they were", async () => {
    const pull = there({ head: { ref: BRANCH, sha: C, repo: REPO } });
    expect(await closePull(held, ours(), pull.number, yes)).toMatchObject({ state: "refused", why: "moved" });
    expect(pull.state).toBe("open");
    // Merged: never closed.
    const merged = there({ state: "closed", merged: true });
    expect(await closePull(held, ours(), merged.number, yes)).toMatchObject({ state: "refused", why: "merged" });
  });
});

describe("where a branch is", () => {
  it("is the commit GitHub says; none where there is no such branch", async () => {
    expect(await branchHead(held, REPO, BRANCH)).toBe(A);
    expect(await branchHead(held, REPO, "agent/nothing")).toBeNull();
  });
});

describe("the check just before writing, and what is read back", () => {
  it("writes nothing where the check made just before writing fails, after every read", async () => {
    const pull = there();
    const no = async () => false;
    expect(await createPull(held, ours(), "Fix login", bodyWith("Fixes it.", MARK), no)).toEqual({ state: "stopped" });
    expect(await editPull(held, ours(), pull.number, { title: "x", body: bodyWith("y", MARK) }, undefined, async () => {}, no)).toEqual({ state: "stopped" });
    expect(await setDraft(held, ours(), pull.number, false, no)).toEqual({ state: "stopped" });
    expect(await closePull(held, ours(), pull.number, no)).toEqual({ state: "stopped" });
    expect(world.writes).toEqual([]);
  });

  it("asks the check after what it was is kept, and only then writes", async () => {
    const pull = there();
    const order: string[] = [];
    await editPull(held, ours(), pull.number, { title: "x", body: bodyWith("y", MARK) }, undefined, async () => void order.push("kept"), async () => (order.push("checked"), true));
    expect(order).toEqual(["kept", "checked"]);
    expect(world.writes).toHaveLength(1);
  });

  it("does not say a write is confirmed where it could not be read back", async () => {
    const pull = there();
    world.afterWrite = (written) => void world.pulls.splice(world.pulls.indexOf(written), 1);
    expect(await closePull(held, ours(), pull.number, yes)).toMatchObject({ state: "done", check: "unconfirmed" });
  });
});
