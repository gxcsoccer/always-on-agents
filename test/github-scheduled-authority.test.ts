import { describe, expect, it } from "vitest";
import { bindingVerdict, membershipVerdict, personalVerdict, repositoryVerdict } from "../src/connectors/github-scheduled-authority";

describe("the evidence for one scheduled repository", () => {
  const grant = { account: 5, generation: 1, mark: "first" };
  const renewed = { account: 5, generation: 2, mark: "second" };
  it("a reminder follows the same account after renewal, a watch follows the original grant", () => {
    expect(personalVerdict({ account: 5 }, renewed)).toEqual({ state: "yes", source: "authorisation" });
    expect(personalVerdict(grant, renewed)).toEqual({ state: "no", source: "authorisation", why: "authorisation refused" });
    expect(personalVerdict(grant, "unreachable")).toEqual({ state: "later", source: "authorisation" });
  });
  it("keeps unknown membership, installation metadata and repository identity apart from a verified change", () => {
    const expected = { kind: "chat-bound" as const, under: "link:1", installation: "9" };
    expect(bindingVerdict(42, expected, "unknown")).toEqual({ state: "later", source: "chat link" });
    expect(bindingVerdict(42, expected, { under: "link:2", installation: "9", repo_id: 42, since: 1 })).toMatchObject({ state: "no", source: "chat link" });
    expect(membershipVerdict("unknown")).toEqual({ state: "later", source: "chat" });
    expect(membershipVerdict("outside")).toMatchObject({ state: "no", source: "chat" });
    expect(repositoryVerdict(42, 42)).toEqual({ state: "yes", source: "repository" });
    expect(repositoryVerdict(42, "unknown")).toEqual({ state: "later", source: "repository" });
    expect(repositoryVerdict(42, 24)).toMatchObject({ state: "no", source: "repository" });
  });
});
