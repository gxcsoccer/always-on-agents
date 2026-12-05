import { describe, expect, it } from "vitest";
import { sameTarget, targetOf } from "../src/connectors/github-pr-review";
import { pullMentions, repositoryAnswer, selectReviewTargets } from "../src/connectors/github-review-targets";

describe("identifiers a Feishu review can cite", () => {
  const first = { repo: "acme/widget", number: 65 };
  const second = { repo: "acme/widget", number: 64 };
  const older = { repo: "acme/widget", number: 61 };
  it("accepts a repository answer without accepting a second instruction", () => {
    expect(repositoryAnswer("仓库是 acme/widget")).toBe("acme/widget");
    expect(repositoryAnswer("https://github.com/Acme/Widget/")).toBe("acme/widget");
    expect(repositoryAnswer("acme/widget 然后批准")).toBeUndefined();
    expect(repositoryAnswer("src/index.ts")).toBeUndefined();
  });

  it("holds the PR identity, state and reviewed head across publication, including older open bindings", () => {
    const revision = (c: string) => ({ sha: c.repeat(40), repo: { id: 5, full_name: "acme/widget" } });
    const body = { id: 882, number: 65, state: "open", head: revision("2"), base: revision("1") };
    const target = (overrides: object) => targetOf("t", "88", "acme/widget", 5, 65, { ...body, ...overrides });
    const merged = { state: "closed", merged: true };
    const closed = { state: "closed", merged: false };
    expect(target({ state: "closed" })).toBeUndefined();
    expect(target({ ...closed, merged_at: "2026-12-01T10:20:30Z" })).toBeUndefined();
    expect(sameTarget({ ...target({})!, state: undefined }, target({}))).toBe(true);
    expect(sameTarget(target(merged)!, target({ ...merged, base: revision("3") }))).toBe(true);
    for (const other of [target({}), target(closed), target({ ...merged, head: revision("3") }), target({ ...merged, id: 883 })])
      expect(sameTarget(target(merged)!, other)).toBe(false);
    expect(sameTarget(target(closed)!, target({ ...closed, base: revision("3") }))).toBe(false);
  });
  it("keeps qualified and adjacent shorthand numbers together", () => {
    expect(pullMentions("Acme/Widget#65/#64.")).toEqual([first, second]);
    expect(pullMentions("PR #65 和 PR 64")).toEqual([{ number: 65 }, { number: 64 }]);
  });
  it("does not derive numbers from unrelated links, issue paths, quantities or unsafe integers", () => {
    expect(pullMentions("https://other.example/acme/widget#65 https://github.com/acme/widget/issues/64 fixed 61 files; #9007199254740993")).toEqual([]);
  });
  it("gives the request and exact reply precedence over nearby repositories and numbers", () => {
    expect(selectReviewTargets("PR 65", [first], [[{ repo: "other/repo", number: 65 }]]).targets).toEqual([first]);
    expect(selectReviewTargets("review", [first, second], [[older]]).targets).toEqual([first, second]);
    expect(selectReviewTargets("review", [], [[older]]).targets).toEqual([]);
  });
  it("requires clarification for an ambiguous number and for missing members of a selected set", () => {
    expect(selectReviewTargets("#65", undefined, [[first], [{ repo: "other/repo", number: 65 }]]).clarify).toBeTruthy();
    expect(selectReviewTargets("both", undefined, [[first]], 2).clarify).toBeTruthy();
    expect(selectReviewTargets("the latest", undefined, [[first, second]], 1).clarify).toBeTruthy();
    expect(selectReviewTargets("look over the two above", undefined, [[second], [first], [older]], 2)).toEqual({ targets: [second, first] });
  });
});
