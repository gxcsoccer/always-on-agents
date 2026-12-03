/**
 * Asking for reviews in a person's name (RFC #243, docs/design/request-reviewers.zh-CN.md): the facts it is chosen from,
 * the tuples a person's own words bind, and how a reviewer is told to be one this request added.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { bindWrites, itemsOf, type Limit, type ProposalItem, type WriteJudgement, within } from "../src/brain/repo-intent";
import { reposIn } from "../src/connectors/repos-in";
import { attribute, codeowners, eventsSince, getWith, matcher, presentOf, type ReviewEvent, reviewerFacts, standingOf, takeBack } from "../src/connectors/github-reviewers";

afterEach(() => vi.unstubAllGlobals());

describe("who owns a file by CODEOWNERS, as GitHub reads it", () => {
  it("goes by the last line that matches, directories and patterns alike, teams too", () => {
    const text = ["# owners", "*       @alice", "/docs/ @bob", "*.ts   @carol @acme/web", "src/legacy/** @dave", "src/legacy/keep.ts", ""].join("\n");
    const files = ["README.md", "docs/a.md", "docs/deep/b.md", "src/x.ts", "src/legacy/y.ts", "src/legacy/keep.ts"];
    expect(codeowners(text, files)).toEqual([
      { owner: "acme/web", files: 1 },
      { owner: "alice", files: 1 },
      { owner: "bob", files: 2 },
      { owner: "carol", files: 1 },
      { owner: "dave", files: 1 },
    ].sort((a, b) => b.files - a.files || a.owner.localeCompare(b.owner)));
    expect(matcher("docs/")("docs/x/y.md")).toBe(true);
    expect(matcher("/docs/")("src/docs/x.md")).toBe(false);
    expect(matcher("docs")("src/docs/x.md")).toBe(true);
    expect(matcher("*.md")("a/b/c.md")).toBe(true);
    expect(matcher("a/*.md")("a/b/c.md")).toBe(false);
    expect(matcher("**/build")("x/y/build/z")).toBe(true);
  });
});

describe("the facts a choice of reviewers is made from", () => {
  const answers = (more: Record<string, unknown> = {}) => {
    const base: Record<string, unknown> = {
      "/repos/acme/core/pulls/5": { number: 5, html_url: "https://github.com/acme/core/pull/5", node_id: "PR_5", state: "open", draft: true, user: { login: "Author", id: 1 }, base: { ref: "main", sha: "basesha" } },
      "/repos/acme/core/pulls/5/files?per_page=100": [{ filename: "src/a.ts", changes: 50 }, { filename: "docs/b.md", changes: 3 }],
      "/repos/acme/core/contents/.github/CODEOWNERS?ref=basesha": { content: btoa("*.ts @bob\n/docs/ @carol @author\n"), encoding: "base64" },
      "/repos/acme/core/pulls/5/requested_reviewers": { users: [{ login: "dave" }], teams: [] },
      "/repos/acme/core/pulls/5/reviews?per_page=100&page=1": [{ user: { login: "erin" }, state: "COMMENTED" }],
      ...more,
    };
    return base;
  };
  const serve = (table: Record<string, unknown>, asked: string[]) =>
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const path = url.pathname + url.search;
      asked.push(path);
      if (path.startsWith("/repos/acme/core/commits?")) return Response.json(url.searchParams.get("path") === "src/a.ts" ? [{ author: { login: "Frank", type: "User" } }, { author: { login: "frank" } }, { author: { login: "dependabot[bot]", type: "Bot" } }, { author: null }] : []);
      const assignee = /^\/repos\/acme\/core\/assignees\/(.+)$/.exec(url.pathname);
      if (assignee) return new Response(null, { status: assignee[1] === "carol" ? 404 : 204 });
      if (path in table) return Response.json(table[path]);
      return Response.json({ message: "Not Found" }, { status: 404 });
    });

  it("reads CODEOWNERS at the base's commit, lists recent committers without bots, and never asks of the author", async () => {
    const asked: string[] = [];
    serve(answers(), asked);
    const { getWith } = await import("../src/connectors/github-reviewers");
    const facts = (await reviewerFacts(getWith("t"), "acme/core", 5)) as any;
    expect(facts).toMatchObject({ author: "author", state: "open", draft: true, codeowners_from: ".github/CODEOWNERS", requested: { users: ["dave"], teams: [] }, reviewed: ["erin"] });
    expect(facts.codeowners.map((each: any) => each.owner).sort()).toEqual(["author", "bob", "carol"]);
    expect(facts.recent).toEqual([{ login: "frank", commits: 2 }]);
    // The author is never asked about; whoever cannot be asked is said so.
    expect(facts.requestable).toEqual({ bob: true, carol: false, frank: true });
    expect(asked).toContain("/repos/acme/core/contents/.github/CODEOWNERS?ref=basesha");
    expect(asked.some((each) => each.includes("/assignees/author"))).toBe(false);
  });

  it("asks of at most fifteen people, the rest said not asked", async () => {
    const asked: string[] = [];
    const files = Array.from({ length: 20 }, (_, i) => ({ filename: `src/f${i}.ts`, changes: 20 - i }));
    serve(answers({ "/repos/acme/core/pulls/5/files?per_page=100": files, "/repos/acme/core/contents/.github/CODEOWNERS?ref=basesha": { content: btoa(files.map((each, i) => `${each.filename} @u${i}`).join("\n")) } }), asked);
    const { getWith } = await import("../src/connectors/github-reviewers");
    const facts = (await reviewerFacts(getWith("t"), "acme/core", 5)) as any;
    const values = Object.values(facts.requestable);
    expect(asked.filter((each) => each.includes("/assignees/"))).toHaveLength(15);
    expect(values.filter((each) => each === "not asked")).toHaveLength(values.length - 15);
  });
});

describe("whose request a reviewer is (§2 I6)", () => {
  const ME = 7;
  const at = (s: number) => 1_000_000 + s * 1000;
  const ev = (id: number, by: number, s: number, more: Partial<ReviewEvent> = {}): ReviewEvent => ({ id, event: "review_requested", by, at: at(s), ...more });
  const window = { from: at(0), to: at(1) };

  it("甲 and 乙: someone else asked for 甲 just before; ours asked for both and added 乙: only 乙 is ours", () => {
    const read = { events: [ev(1, 9, 0, { user: "jia" }), ev(2, ME, 1, { user: "yi" })], complete: true };
    const got = attribute({ users: ["jia", "yi"], teams: [] }, { users: [], teams: [] }, { users: ["jia", "yi"], teams: [] }, read, ME, window);
    expect(got.users).toEqual({ jia: { as: "satisfied", why: "someone_else" }, yi: { as: "ours", event: 2, at: at(1) } });
  });

  it("one there before is not ours; one in the answer with no event of this request's is not claimed", () => {
    const read = { events: [], complete: true };
    const got = attribute({ users: ["a", "b"], teams: [] }, { users: ["a"], teams: [] }, { users: ["a", "b"], teams: [] }, read, ME, window);
    expect(got.users.a).toEqual({ as: "satisfied", why: "before" });
    expect(got.users.b).toMatchObject({ as: "unknown" });
  });

  it("two events in the window, ours and another's: not told apart, so not ours; incomplete events: not ours", () => {
    const both = attribute({ users: ["a"], teams: [] }, { users: [], teams: [] }, { users: ["a"], teams: [] }, { events: [ev(1, ME, 0, { user: "a" }), ev(2, 9, 1, { user: "a" })], complete: true }, ME, window);
    expect(both.users.a).toMatchObject({ as: "unknown", why: "unclear" });
    const short = attribute({ users: ["a"], teams: [] }, { users: [], teams: [] }, { users: ["a"], teams: [] }, { events: [ev(1, ME, 0, { user: "a" })], complete: false }, ME, window);
    expect(short.users.a).toMatchObject({ as: "unknown", why: "incomplete" });
  });

  it("a team no longer listed is only that, seen: not known to be anyone's, never taken back (assignment is not told in v1)", () => {
    const read = { events: [ev(1, ME, 0, { team: "web" }), { id: 2, event: "review_request_removed" as const, by: 99, at: at(1), team: "web" }, ev(3, 99, 1, { user: "m1" })], complete: true };
    const got = attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: ["m1"], teams: [] }, read, ME, window);
    expect(got.teams.web).toEqual({ as: "unknown", why: "not_listed" });
  });

  it("a team still listed, asked by this request alone, is its own", () => {
    const read = { events: [ev(1, ME, 0, { team: "web" })], complete: true };
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: [], teams: ["web"] }, read, ME, window).teams.web).toEqual({ as: "ours", event: 1, at: at(0) });
  });

  it("Two from the review of a1729f7: a member event in the same second, before ours; and an unrelated request in the window after an empty answer", () => {
    const same = { events: [{ id: 9, event: "review_requested" as const, by: 8, at: at(0), user: "m1" }, ev(10, ME, 0, { team: "web" }), { id: 11, event: "review_request_removed" as const, by: 8, at: at(0), team: "web" }], complete: true };
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: ["m1"], teams: [] }, same, ME, window).teams.web.as).toBe("unknown");
    const empty = { events: [ev(10, ME, 0, { team: "web" }), { id: 11, event: "review_request_removed" as const, by: 8, at: at(1), team: "web" }, { id: 12, event: "review_requested" as const, by: 8, at: at(1), user: "other" }], complete: true };
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: [], teams: [] }, empty, ME, window).teams.web.as).toBe("unknown");
  });

  it("what is taken back: only ours, still asked, not reviewed, nothing about them since our event", () => {
    const read = { events: [ev(10, ME, 0, { user: "a" }), ev(11, ME, 0, { user: "b" }), ev(12, ME, 0, { user: "c" }), ev(13, 9, 5, { user: "c" }), ev(14, ME, 0, { user: "d" })], complete: true };
    const now = { users: ["a", "c", "d"], teams: [], reviewed: ["d"] };
    const { remove, kept } = takeBack({ users: { a: 10, b: 11, c: 12, d: 14 }, teams: {} }, now, read);
    expect(remove).toEqual({ users: ["a"], teams: [] });
    expect(kept).toEqual([
      { target: "b", why: "not_requested" },
      { target: "c", why: "changed_since" },
      { target: "d", why: "reviewed" },
    ]);
    // Events not read whole: nothing taken back.
    expect(takeBack({ users: { a: 10 }, teams: {} }, now, { ...read, complete: false }).remove).toEqual({ users: [], teams: [] });
  });
});

/** A judgement's explicit limits where the person set none. */
const NO_LIMIT: Limit = { only_prs: [], only_users: [], only_teams: [], exclude_prs: [], exclude_users: [], exclude_teams: [], none: false };

describe("the tuples a person's own words bind (§2 I1)", () => {
  const L = (more: Partial<Limit>): Limit => ({ only_prs: [], only_users: [], only_teams: [], exclude_prs: [], exclude_users: [], exclude_teams: [], none: false, ...more });
  const j = (more: Partial<WriteJudgement>): WriteJudgement => ({ asked: "yes", confident: true, repo: "acme/a", prs: "all_open", condition: "none", people: null, per_pr_max: null, when: "now", limit: L({}), ...more });

  it("每天总结 A 和 B，只给 A 中没有 reviewer 的 PR 安排评审: a tuple for A alone, with its condition", () => {
    const own = ["每天总结 acme/a 和 acme/b，只给 acme/a 中没有 reviewer 的 PR 安排评审"];
    const bound = bindWrites([j({ condition: "no_reviewer" })], own, reposIn);
    expect(bound).toEqual([{ action: "request_reviewers", repo: "acme/a", prs: "all_open", condition: "no_reviewer", people: null, per_pr_max: 10, by: "own" }]);
    // A call on B, or one wider than its condition, falls outside it.
    expect(within(bound as any, { repo: "acme/b", number: 1, users: ["x"], teams: [], condition: "no_reviewer" })).toHaveProperty("why");
    expect(within(bound as any, { repo: "acme/a", number: 1, users: ["x"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(bound as any, { repo: "acme/a", number: 1, users: ["x"], teams: [], condition: "no_reviewer" })).not.toHaveProperty("why");
  });

  it("a condition this cannot keep makes none, never one without it", () => {
    expect(bindWrites([j({ condition: "other" })], ["只给 acme/a 中标了 backend 的 PR 安排 reviewer"], reposIn)).toHaveProperty("why");
  });

  it("the request authorises the action; the repository is the model's to resolve, and the rest the agent's to choose within what the judgement read (RFC #257 §12-5)", () => {
    // Not written out: as the judgement resolved it.
    expect(bindWrites([j({})], ["给那个仓库安排 reviewer"], reposIn)).toEqual([expect.objectContaining({ repo: "acme/a", by: "model" })]);
    // Not a repository's name at all: asked.
    expect(bindWrites([j({ repo: "aoa" })], ["给 aoa 安排 reviewer"], reposIn)).toHaveProperty("why");
    // Which pull requests and whom: chosen, not written out.
    expect(bindWrites([j({ prs: [12] })], ["给 acme/a 的 PR 安排 reviewer"], reposIn)).toEqual([expect.objectContaining({ prs: [12], by: "own" })]);
    expect(bindWrites([j({ prs: [12] })], ["给 acme/a#12 安排 reviewer"], reposIn)).toEqual([expect.objectContaining({ prs: [12] })]);
    // Whom, as the judgement read it: the limit.
    expect(bindWrites([j({ people: { users: ["bob"], teams: [] } })], ["给 acme/a 的 PR 只请 @bob review"], reposIn, "now", { handles: ["bob"] })).toEqual([expect.objectContaining({ people: { users: ["bob"], teams: [] } })]);
    // A chat's own @ of someone (a display name, not typed as a handle) is no login.
    expect(itemsOf(["请 @Alice review acme/a#3"], []).people).toEqual([]);
    // @org/team: a team, and no repository.
    expect(itemsOf(["请 @acme/platform review"], ["acme/platform"]).people).toEqual([{ name: "acme/platform", team: true }]);
    expect(reposIn("@acme/platform")).toEqual([]);
    expect(reposIn("acme/core @acme/platform")).toEqual(["acme/core"]);
  });

  it("the repository by the message replied to, or as the model resolves it (RFC #257 §24.2)", () => {
    expect(bindWrites([j({})], ["给这个仓库的开放 PR 安排 reviewer"], reposIn, "now", { parentRepos: ["acme/a"] })).toEqual([expect.objectContaining({ repo: "acme/a", by: "parent" })]);
    expect(bindWrites([j({})], ["给 aoa 的 PR 安排合适的 reviewer"], reposIn, "now", { candidates: ["acme/a"] })).toEqual([expect.objectContaining({ repo: "acme/a", by: "model" })]);
    expect(bindWrites([j({ repo: "acme/z" })], ["给 aoa 的 PR 安排合适的 reviewer"], reposIn, "now", { candidates: ["acme/a"] })).toEqual([expect.objectContaining({ repo: "acme/z", by: "model" })]);
  });

  it("limits as the judgement read them, held to as a ceiling: nothing read by rote any more of a request in their own words (RFC #257 §12-5)", () => {
    // What it read is what it is: the pull requests, whom, how many, the one condition.
    expect(bindWrites([j({ prs: [5] })], ["给 acme/a 只给 #5 安排 reviewer"], reposIn)).toEqual([expect.objectContaining({ prs: [5] })]);
    expect(bindWrites([j({ prs: [6, 7] })], ["给 acme/a 的开放 PR 安排 reviewer，除了 #5"], reposIn)).toEqual([expect.objectContaining({ prs: [6, 7] })]);
    expect(bindWrites([j({ prs: [5], condition: "no_reviewer", people: { users: ["alice"], teams: [] } })], ["ask @alice to review acme/a PR #5 only if it has no reviewer yet"], reposIn, "now", { handles: ["alice"] })).toEqual([expect.objectContaining({ prs: [5], condition: "no_reviewer", people: { users: ["alice"], teams: [] } })]);
    // Exclusions and other conditions are not kept here: turned down, never taken as an allowance.
    expect(bindWrites([j({ condition: "other" })], ["给 acme/a 的开放 PR 安排 reviewer，除了 bot 提的"], reposIn)).toHaveProperty("why");
    // Empty sets and bounds of none: turned down, never made into anyone or into ten.
    expect(bindWrites([j({ prs: [] })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ people: { users: [], teams: [] } })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ per_pr_max: 0 })], ["acme/a"], reposIn)).toHaveProperty("why");
    // At most ten a pull request, whatever was asked; a team only of that repository's organisation.
    expect(bindWrites([j({ per_pr_max: 30 })], ["acme/a"], reposIn)).toEqual([expect.objectContaining({ per_pr_max: 10 })]);
    expect(bindWrites([j({ people: { users: [], teams: ["other/web"] } })], ["acme/a"], reposIn)).toHaveProperty("why");
    // Not plain: never widened.
    expect(bindWrites([j({ prs: "unclear" })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ people: "unclear" })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ per_pr_max: "unclear" })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ condition: "unclear" })], ["acme/a"], reposIn)).toHaveProperty("why");
  });

  it("explicit limits the judgement found are held to, however wide the rest of it (RFC #257 §24.3 condition 4)", () => {
    // 只给 #5, judged all open: #5 alone.
    const five = bindWrites([j({ prs: "all_open", limit: L({ only_prs: [5] }) })], ["给 acme/a 只给 #5 安排 reviewer"], reposIn) as any[];
    expect(five).toEqual([expect.objectContaining({ prs: [5] })]);
    expect(within(five, { repo: "acme/a", number: 6, users: ["bob"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(five, { repo: "acme/a", number: 5, users: ["bob"], teams: [], condition: "none" })).not.toHaveProperty("why");
    // 除了 #5, judged all open: never #5.
    const notFive = bindWrites([j({ prs: "all_open", limit: L({ exclude_prs: [5] }) })], ["给 acme/a 的开放 PR 安排 reviewer，除了 #5"], reposIn) as any[];
    expect(within(notFive, { repo: "acme/a", number: 5, users: ["bob"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(notFive, { repo: "acme/a", number: 6, users: ["bob"], teams: [], condition: "none" })).not.toHaveProperty("why");
    // 只请 @bob, judged anyone; 别请 @alice, judged with her: bob alone, never alice.
    const bob = bindWrites([j({ limit: L({ only_users: ["bob"] }) })], ["给 acme/a 的 PR 只请 @bob"], reposIn) as any[];
    expect(bob).toEqual([expect.objectContaining({ people: { users: ["bob"], teams: [] } })]);
    const notAlice = bindWrites([j({ people: { users: ["alice", "carol"], teams: [] }, limit: L({ exclude_users: ["alice"] }) })], ["别请 @alice"], reposIn) as any[];
    expect(notAlice).toEqual([expect.objectContaining({ people: { users: ["carol"], teams: [] } })]);
    expect(within(bindWrites([j({ limit: L({ exclude_users: ["alice"] }) })], ["别请 @alice"], reposIn) as any[], { repo: "acme/a", number: 5, users: ["alice"], teams: [], condition: "none" })).toHaveProperty("why");
    // Nothing left within them, none at all, or a limit that could not be put so: not done, or asked.
    expect(bindWrites([j({ prs: [6], limit: L({ only_prs: [5] }) })], ["只给 #5"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ limit: L({ none: true }) })], ["先别请了"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ limit: "unclear" })], ["除了周末提的那些"], reposIn)).toHaveProperty("why");
    // A judgement with no limits at all is no answer: never taken as unlimited.
    expect(bindWrites([j({ limit: undefined })], ["给 acme/a 只给 #5 安排 reviewer"], reposIn)).toHaveProperty("why");
  });

  it("explicit limits apply to a proposal accepted too, before anything is minted", () => {
    const proposal: ProposalItem[] = [
      { repo: "acme/a", repo_id: 7, number: 32, users: ["jia", "yi"], teams: [], condition: "none" },
      { repo: "acme/a", repo_id: 7, number: 29, users: ["bing"], teams: [], condition: "none" },
    ];
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", limit: L({ only_prs: [29] }) })], ["好，只要 29"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [29], people: { users: ["bing"], teams: [] }, exact: true })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", limit: L({ exclude_users: ["yi"] }) })], ["好，别请 yi"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia"], teams: [] } }), expect.objectContaining({ prs: [29] })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", limit: L({ none: true }) })], ["算了，都不要"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", limit: "unclear" })], ["好，但周末的别动"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", limit: L({ only_prs: [99] }) })], ["只要 99"], reposIn, "now", { proposal })).toHaveProperty("why");
    // How many a pull request, said in accepting: held to; where more are proposed and it is not plain whom, asked.
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", per_pr_max: 1 })], ["好，每个 PR 最多一个人"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: ["jia"], teams: [] }, { item: 2, users: ["bing"], teams: [] }], per_pr_max: 1 })], ["好，32 请 jia，每个最多一个"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia"], teams: [] } }), expect.objectContaining({ prs: [29] })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", per_pr_max: "unclear" })], ["好，少请几个"], reposIn, "now", { proposal })).toHaveProperty("why");
  });

  it("a reply to a proposal delivered is bound to that proposal, whatever the judgement called it", () => {
    const proposal: ProposalItem[] = [{ repo: "acme/a", repo_id: 7, number: 32, users: ["jia"], teams: [], condition: "none" }];
    expect(bindWrites([j({ via: "own", keep: "all" })], ["好"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia"], teams: [] }, exact: true })]);
    // Taken as a request of their own, wider than the proposal: never that; what of the proposal they accept is asked.
    expect(bindWrites([j({ via: "own", prs: "all_open" })], ["都安排一下"], reposIn, "now", { proposal })).toHaveProperty("why");
  });

  it("a proposal accepted: exactly its items, narrowed only; never another's person, never more (design §2 R3)", () => {
    const proposal: ProposalItem[] = [
      { repo: "acme/a", repo_id: 7, number: 32, users: ["jia", "yi"], teams: [], condition: "none" },
      { repo: "acme/a", repo_id: 7, number: 29, users: ["bing"], teams: [], condition: "no_reviewer" },
    ];
    const all = bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["确认"], reposIn, "now", { proposal }) as any[];
    expect(all).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia", "yi"], teams: [] }, exact: true, repo_id: 7 }), expect.objectContaining({ prs: [29], condition: "no_reviewer", exact: true })]);
    // Exactly the list: a part of it is not sent, so that one batch for the pull request does not leave the rest out.
    expect(within(all, { repo: "acme/a", number: 32, users: ["jia"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(all, { repo: "acme/a", number: 32, users: ["jia", "yi"], teams: [], condition: "none" })).not.toHaveProperty("why");
    expect(within(all, { repo: "acme/a", number: 29, users: ["bing"], teams: [], condition: "none" })).toHaveProperty("why");
    // Narrowed: the first only; someone of another item, or an item not there: none.
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: ["jia"], teams: [] }] })], ["只请 jia"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia"], teams: [] } })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: ["bing"], teams: [] }] })], ["#32 请 bing"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 3, users: ["x"], teams: [] }] })], ["第三个"], reposIn, "now", { proposal })).toHaveProperty("why");
    // Accepted under the condition that can be kept, as judged from their words (no wording looked for): held to as a
    // ceiling on every item, the stricter of it and the item's own (RFC #257 §24.3 condition 4).
    const strict = bindWrites([j({ via: "accepted_proposal", keep: "all", condition: "no_reviewer" })], ["好，只处理还没人评审的 PR"], reposIn, "now", { proposal }) as any[];
    expect(strict).toEqual([expect.objectContaining({ prs: [32], condition: "no_reviewer", exact: true }), expect.objectContaining({ prs: [29], condition: "no_reviewer" })]);
    expect(within(strict, { repo: "acme/a", number: 32, users: ["jia", "yi"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(strict, { repo: "acme/a", number: 32, users: ["jia", "yi"], teams: [], condition: "no_reviewer" })).not.toHaveProperty("why");
    // An item's own condition is never loosened by an acceptance without one; a condition that cannot be kept: not done.
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", condition: "none" })], ["好"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [32], condition: "none" }), expect.objectContaining({ prs: [29], condition: "no_reviewer" })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", condition: "other" })], ["好，只处理周一提的"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", condition: "unclear" })], ["好，看情况"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 2, users: ["bing"], teams: [] }], condition: "no_reviewer" })], ["可以，只在还没有 reviewer 时请"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [29], condition: "no_reviewer" })]);
    // Narrowing by an exclusion written beside a number ("#32 不用") is not read by rote: they are asked to say it positively.
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 2, users: ["bing"], teams: [] }] })], ["#32 不用"], reposIn, "now", { proposal })).toHaveProperty("why");
    // Narrowing in plain words, nothing written out: as the judgement kept it.
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 2, users: ["bing"], teams: [] }] })], ["只要第二个"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [29] })]);
    // Narrowed to a team of the item; names said twice, once; an item twice, or two acceptances: not plain.
    const teamed: ProposalItem[] = [{ id: "p1", repo: "acme/a", repo_id: 7, number: 5, users: ["jia"], teams: ["acme/web"], condition: "none" }];
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: [], teams: ["acme/web", "acme/web"] }] })], ["只请 web 组"], reposIn, "now", { proposal: teamed })).toEqual([expect.objectContaining({ prs: [5], people: { users: [], teams: ["acme/web"] }, per_pr_max: 1, from: "p1" })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: ["jia"], teams: [] }, { item: 1, users: [], teams: ["acme/web"] }] })], ["好"], reposIn, "now", { proposal: teamed })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" }), j({ via: "accepted_proposal", keep: "all" })], ["好"], reposIn, "now", { proposal: teamed })).toHaveProperty("why");
    // What their reply writes out holds by rote on this path too: an exclusion beside it is not plain; positive tokens cap.
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["好，#32 不用了，其他按你说的来"], reposIn, "now", { proposal })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["@jia 就不用了"], reposIn, "now", { proposal, handles: ["jia"] })).toHaveProperty("why");
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["只要 #29"], reposIn, "now", { proposal })).toEqual([expect.objectContaining({ prs: [29], people: { users: ["bing"], teams: [] } })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["只请 @jia"], reposIn, "now", { proposal, handles: ["jia"] })).toEqual([expect.objectContaining({ prs: [32], people: { users: ["jia"], teams: [] } })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["只要 #99"], reposIn, "now", { proposal })).toHaveProperty("why");
    // An item emptied by the handles is not held to the condition: only what is kept is.
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all", condition: "no_reviewer" })], ["只请 @bing，只在还没有 reviewer 时请"], reposIn, "now", { proposal, handles: ["bing"] })).toEqual([expect.objectContaining({ prs: [29], people: { users: ["bing"], teams: [] }, condition: "no_reviewer", item: 2 })]);
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["好"], reposIn, "now", { proposal })).toHaveLength(2);
    // Nothing kept: nothing done.
    expect(bindWrites([j({ via: "accepted_proposal", keep: [{ item: 1, users: [], teams: [] }] })], ["都不要了"], reposIn, "now", { proposal })).toHaveProperty("why");
    // Which they kept not made out (keep missing): nothing, never the whole of it.
    expect(bindWrites([j({ via: "accepted_proposal" })], ["只要第一项"], reposIn, "now", { proposal })).toHaveProperty("why");
    // No proposal bound to what they replied to: a 确认 inherits nothing.
    expect(bindWrites([j({ via: "accepted_proposal", keep: "all" })], ["确认"], reposIn)).toHaveProperty("why");
  });

  it("not plain, or not sure: none", () => {
    expect(bindWrites([j({ asked: "unsure" })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ confident: false })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ asked: "no" })], ["acme/a"], reposIn)).toHaveProperty("why");
    expect(bindWrites(undefined, ["acme/a"], reposIn)).toHaveProperty("why");
  });

  it("only the people named, and no more than said: 只请甲, 找两个", () => {
    const named = bindWrites([j({ people: { users: ["jia"], teams: [] } })], ["acme/a 只请 jia review"], reposIn) as any;
    expect(within(named, { repo: "acme/a", number: 3, users: ["yi"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(named, { repo: "acme/a", number: 3, users: ["jia"], teams: [], condition: "none" })).not.toHaveProperty("why");
    const two = bindWrites([j({ per_pr_max: 2 })], ["给 acme/a 的 PR 找两个 reviewer"], reposIn) as any;
    expect(within(two, { repo: "acme/a", number: 3, users: ["a", "b", "c"], teams: [], condition: "none" })).toHaveProperty("why");
    expect(within(two, { repo: "acme/a", number: 3, users: ["a", "b"], teams: [], condition: "none" })).not.toHaveProperty("why");
  });
});

describe("who has reviewed, read whole (§2 I7)", () => {
  it("reads every page of reviews; one that cannot be read whole is not taken as nobody", async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ user: { login: `r${i}` }, state: "COMMENTED" }));
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/requested_reviewers")) return Response.json({ users: [{ login: "late" }], teams: [] });
      const p = Number(url.searchParams.get("page") ?? 1);
      return Response.json(p === 1 ? page(100) : p === 2 ? [{ user: { login: "late" }, state: "APPROVED" }] : []);
    });
    const now = await standingOf(getWith("t"), "acme/core", 5);
    expect(typeof now === "object" && now.reviewed.includes("late")).toBe(true);
    // Taking back goes by it: one who reviewed on the second page is not taken back.
    const read = { events: [{ id: 1, event: "review_requested" as const, by: 7, at: 1, user: "late" }], complete: true };
    expect(takeBack({ users: { late: 1 }, teams: {} }, now as any, read).remove.users).toEqual([]);
    // Not of the expected shape: not known.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      return url.pathname.endsWith("/requested_reviewers") ? Response.json({ users: [], teams: [] }) : Response.json({ not: "a list" });
    });
    expect(await standingOf(getWith("t"), "acme/core", 5)).toBe("unreachable");
  });
});

describe("what is too loose to bind (§2 I1)", () => {
  it("an explicit empty set of people, or a bound of none, is turned down, never taken as anyone or as ten", () => {
    const j = (more: Partial<WriteJudgement>): WriteJudgement => ({ asked: "yes", confident: true, repo: "acme/a", prs: "all_open", condition: "none", people: null, per_pr_max: null, when: "now", limit: NO_LIMIT, ...more });
    expect(bindWrites([j({ people: { users: [], teams: [] } })], ["给 acme/a 的 PR 安排 reviewer"], reposIn)).toHaveProperty("why");
    expect(bindWrites([j({ per_pr_max: 0 })], ["给 acme/a 的 PR 安排 reviewer"], reposIn)).toHaveProperty("why");
  });

  it("a team is kept whole (org/team) and must be of the repository's own organisation", () => {
    const j: WriteJudgement = { asked: "yes", confident: true, repo: "acme/a", prs: "all_open", condition: "none", people: { users: [], teams: ["acme/platform"] }, per_pr_max: null, when: "now", limit: NO_LIMIT };
    const bound = bindWrites([j], ["给 acme/a 的 PR 请 @acme/platform review"], reposIn) as any;
    expect(bound[0].people.teams).toEqual(["acme/platform"]);
    expect(within(bound, { repo: "acme/a", number: 1, users: [], teams: ["acme/platform"], condition: "none" })).not.toHaveProperty("why");
    expect(within(bound, { repo: "acme/a", number: 1, users: [], teams: ["other/platform"], condition: "none" })).toHaveProperty("why");
  });
});

describe("who has reviewed, when GitHub does not say who", () => {
  it("a review whose author is not given is a review all the same, of someone not known; and ten whole pages with no next is whole", async () => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/requested_reviewers")) return Response.json({ users: [], teams: [] });
      return Response.json([{ user: null, state: "APPROVED" }]);
    });
    const now = await standingOf(getWith("t"), "acme/core", 5);
    expect(now).toMatchObject({ reviewed: [], reviewed_unknown: true });
    // Taking back: one whose review may be that one is not taken back.
    const read = { events: [{ id: 1, event: "review_requested" as const, by: 7, at: 1, user: "x" }], complete: true };
    expect(takeBack({ users: { x: 1 }, teams: {} }, { ...(now as any), users: ["x"] }, read).remove.users).toEqual([]);
    // Exactly ten full pages, and GitHub says there is no next: read whole.
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      if (url.pathname.endsWith("/requested_reviewers")) return Response.json({ users: [], teams: [] });
      const p = Number(url.searchParams.get("page") ?? 1);
      const body = Array.from({ length: 100 }, (_, i) => ({ user: { login: `p${p}u${i}` }, state: "COMMENTED" }));
      return new Response(JSON.stringify(body), { headers: { "content-type": "application/json", ...(p < 10 ? { link: `<https://api.github.com/x?page=${p + 1}>; rel="next"` } : {}) } });
    });
    const whole = await standingOf(getWith("t"), "acme/core", 5);
    expect(typeof whole === "object" && whole.reviewed.length).toBe(1000);
  });
});

describe("the outside review of #247: what is read, and what is bound", () => {
  it("an event GitHub gives without its id or time makes the reading not whole; one without who did it is no one's", async () => {
    vi.stubGlobal("fetch", async () => Response.json([{ id: 1, event: "review_requested", created_at: new Date(5000).toISOString(), requested_reviewer: { login: "a" } }, { id: null, event: "review_requested", created_at: "x", requested_reviewer: { login: "b" } }]));
    const read = await eventsSince(getWith("t"), "acme/core", 5, 0);
    expect(read).toMatchObject({ complete: false });
    expect(read !== "unreachable" && read.events.find((each) => each.user === "a")?.by).toBe(-1);
  });

  it("someone who reviewed before this request asked them again is taken back; one who reviewed since is not", async () => {
    const ownAt = 10_000;
    const read = { events: [{ id: 9, event: "review_requested" as const, by: 7, at: ownAt, user: "bob" }], complete: true };
    const before = { users: ["bob"], teams: [], reviewed: ["bob"], reviewed_at: { bob: ownAt - 5_000 } };
    expect(takeBack({ users: { bob: 9 }, teams: {} }, before as any, read).remove.users).toEqual(["bob"]);
    const since = { users: ["bob"], teams: [], reviewed: ["bob"], reviewed_at: { bob: ownAt + 5_000 } };
    expect(takeBack({ users: { bob: 9 }, teams: {} }, since as any, read).remove.users).toEqual([]);
    // A team kept is said as a team.
    expect(takeBack({ users: {}, teams: { web: 9 } }, { users: [], teams: [], reviewed: [] } as any, { events: [{ id: 9, event: "review_requested" as const, by: 7, at: ownAt, team: "web" }], complete: true }).kept).toEqual([{ target: "team:web", why: "not_requested" }]);
  });

  it("a team that is not org/slug, or a list of pull requests that is empty, binds nothing", () => {
    const j = (more: Partial<WriteJudgement>): WriteJudgement => ({ asked: "yes", confident: true, repo: "acme/a", prs: "all_open", condition: "none", people: null, per_pr_max: null, when: "now", limit: NO_LIMIT, ...more });
    expect(bindWrites([j({ prs: [] })], ["给 acme/a 的 PR 安排 reviewer"], reposIn)).toHaveProperty("why");
    for (const team of ["acme/", "acme/a/b"]) expect(bindWrites([j({ people: { users: [], teams: [team] } })], [`给 acme/a 的 PR 请 @${team} review`], reposIn)).toHaveProperty("why");
  });

  it("a target GitHub's answer does not list is not this request's, whatever its events", () => {
    const read = { events: [{ id: 1, event: "review_requested" as const, by: 7, at: 1000, user: "a" }], complete: true };
    const got = attribute({ users: ["a"], teams: [] }, { users: [], teams: [] }, { users: [], teams: [] }, read, 7, { from: 1000, to: 1000 });
    expect(got.users.a.as).not.toBe("ours");
  });
});

describe("The review round on a1155d4: events not saying whom, or not saying who", () => {
  it("an event after ours that names no one keeps the taking back open", async () => {
    const ev = (id: number, more: object) => ({ id, created_at: new Date(1000 * id).toISOString(), event: "review_requested", actor: { id: 7 }, ...more });
    const read = await eventsSince(async () => ({ status: 200, body: [ev(1, { requested_reviewer: { login: "bob" } }), ev(2, { requested_reviewer: null, requested_team: null, actor: { id: 8 } })] }), "acme/core", 5, 0);
    if (read === "unreachable") throw new Error("read");
    expect(takeBack({ users: { bob: 1 }, teams: {} }, { users: ["bob"], teams: [], reviewed: [] }, read).remove.users).toEqual([]);
  });

  it("a request whose actor is not said is not known to be anyone's", async () => {
    const read = await eventsSince(async () => ({ status: 200, body: [{ id: 1, created_at: new Date(1000).toISOString(), event: "review_requested", actor: null, requested_reviewer: { login: "bob" } }] }), "acme/core", 5, 0);
    if (read === "unreachable") throw new Error("read");
    const name = { users: ["bob"], teams: [] };
    expect(attribute(name, { users: [], teams: [] }, name, read, 7, { from: 0, to: 2000 }).users.bob.as).toBe("unknown");
  });
});

describe("The review round on ecc69de: a team removed by hand", () => {
  it("a team removed by someone, with nobody put in its place, is not GitHub assigning its members", () => {
    const events = [{ id: 10, event: "review_requested" as const, by: 7, at: 1000, team: "web" }, { id: 11, event: "review_request_removed" as const, by: 8, at: 1500, team: "web" }];
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: [], teams: [] }, { events, complete: true }, 7, { from: 1000, to: 2000 }).teams.web.as).toBe("unknown");
    // With members put in its place by that same one just then: still only a team no longer listed (not told in v1).
    const assigned = [...events, { id: 12, event: "review_requested" as const, by: 8, at: 1500, user: "m1" }];
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: ["m1"], teams: [] }, { events: assigned, complete: true }, 7, { from: 1000, to: 2000 }).teams.web.as).toBe("unknown");
  });
});

describe("the fourth outside review: assigned only as GitHub does it", () => {
  it("members seen before ours, or a team still asked, is not assignment", () => {
    const base = [{ id: 10, event: "review_requested" as const, by: 7, at: 1000, team: "web" }, { id: 11, event: "review_request_removed" as const, by: 8, at: 1500, team: "web" }];
    // Members put there before our own request: not in its place.
    const earlier = [...base, { id: 9, event: "review_requested" as const, by: 8, at: 990, user: "m1" }];
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: ["m1"], teams: [] }, { events: earlier, complete: true }, 7, { from: 1000, to: 2000 }).teams.web.as).not.toBe("satisfied");
    // Still asked, as GitHub answered: not replaced.
    const still = [...base, { id: 12, event: "review_requested" as const, by: 8, at: 1500, user: "m1" }];
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: ["m1"], teams: ["web"] }, { events: still, complete: true }, 7, { from: 1000, to: 2000 }).teams.web).not.toEqual({ as: "satisfied", why: "team_assigned" });
  });
});

describe("Review on d58d444: assignment within this request's own window, tied to its members", () => {
  it("a removal minutes later, with someone else asked just before it, is only a removal seen", () => {
    const events = [
      { id: 10, event: "review_requested" as const, by: 7, at: 1000, team: "web" },
      { id: 11, event: "review_requested" as const, by: 8, at: 1000 + 210_000, user: "other" },
      { id: 12, event: "review_request_removed" as const, by: 8, at: 1000 + 240_000, team: "web" },
    ];
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: [], teams: [] }, { events, complete: true }, 7, { from: 1000, to: 1000 }).teams.web.as).toBe("unknown");
  });
});

describe("Review on 3d22f72: an answer not read is not an empty list", () => {
  it("a 201 whose body is null, or without its lists, leaves who is listed not known, never 'not listed'", () => {
    expect(presentOf(null)).toBeUndefined();
    expect(presentOf({})).toBeUndefined();
    expect(presentOf({ requested_reviewers: [], requested_teams: [] })).toEqual({ users: [], teams: [] });
    // (One entry not read leaves the whole list not read: it is never dropped, as if it were not there.)
    expect(presentOf({ requested_reviewers: [], requested_teams: [{}] })).toBeUndefined();
    expect(presentOf({ requested_reviewers: [{ login: "" }], requested_teams: [] })).toBeUndefined();
    expect(presentOf({ requested_reviewers: [{ login: 5 }], requested_teams: [] })).toBeUndefined();
    expect(presentOf({ requested_reviewers: [null], requested_teams: [] })).toBeUndefined();
    expect(presentOf({ requested_reviewers: [{ login: "Bob" }], requested_teams: [{ slug: "web" }] })).toEqual({ users: ["bob"], teams: ["web"] });
    const read = { events: [{ id: 10, event: "review_requested" as const, by: 7, at: 1000, team: "web" }], complete: true };
    for (const body of [null, {}]) {
      const got = attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, presentOf(body), read, 7, { from: 1000, to: 1000 });
      expect(got.teams.web).toEqual({ as: "unknown", why: "no_answer" });
    }
    // Read, and empty: no longer listed.
    expect(attribute({ users: [], teams: ["web"] }, { users: [], teams: [] }, { users: [], teams: [] }, read, 7, { from: 1000, to: 1000 }).teams.web).toEqual({ as: "unknown", why: "not_listed" });
  });
});

describe("a request for reviews stopped here, said as far as it reaches (#249)", () => {
  it("what it rested on taken back: this call and those not yet sent stop, what was done stands, nothing is tried again", async () => {
    const { reachOf, stoppedHere } = await import("../src/connectors/github-grant");
    const why = "a message this rests on was taken back or changed";
    expect(reachOf(why)).toBe("withdrawn");
    const said = stoppedHere(why, reachOf(why), false);
    expect(said).toContain("Not sent to GitHub");
    expect(said).toContain("no longer stands");
    expect(said).toContain("not to be tried again");
    expect(said).toContain("what was already done stands");
    expect(said).toContain("by this call");
    expect(said).not.toContain("whole request");
    expect(said).not.toContain("choose again");
    expect(said).not.toContain("ask again");
  });

  it("not judged just now: try again later; their words not asking at all: the whole request, once", async () => {
    const { reachOf, stoppedHere } = await import("../src/connectors/github-grant");
    expect(reachOf("it could not be judged just now what they asked to be written; nothing is written in their name")).toBe("now");
    expect(stoppedHere("x", "now", false)).toContain("ask again in a little while");
    expect(reachOf("their own words do not ask for this to be done in their name")).toBe("request");
    const whole = stoppedHere("their own words do not ask for this to be done in their name", "request", false);
    expect(whole).toContain("whole request");
    expect(whole).toContain("replying to that message");
    expect(stoppedHere("x", "item", false)).toContain("Only this call was not sent");
  });
});
