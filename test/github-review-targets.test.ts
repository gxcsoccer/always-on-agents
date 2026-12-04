import { describe, expect, it } from "vitest";
import { pullMentions, selectReviewTargets } from "../src/connectors/github-review-targets";

describe("identifiers a Feishu review can cite", () => {
  const first = { repo: "acme/widget", number: 65 };
  const second = { repo: "acme/widget", number: 64 };
  const older = { repo: "acme/widget", number: 61 };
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
