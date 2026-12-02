import { describe, expect, it } from "vitest";
import { merge, planFor, publishes, readPlan } from "../src/workers/sandbox/plan";

describe("what sandbox work may push to (docs/design/draft-prs.zh-CN.md)", () => {
  it("is a repository read with the asker's own authorisation that they asked to have changed, or the one repository of work under a tenant's right", () => {
    const plan = planFor(["https://github.com/acme/core", "https://github.com/acme/infra", "https://github.com/acme/site"], ["acme/core", "acme/infra"], undefined, ["https://github.com/acme/core", "https://github.com/acme/site"]);
    expect(publishes(plan, "acme/core")).toBe("person");
    // Lent theirs, but not asked to be changed: read only.
    expect(publishes(plan, "acme/infra")).toBeUndefined();
    // Read as anyone would: never pushed to, whatever was asked.
    expect(publishes(plan, "acme/site")).toBeUndefined();
    // Under the repository's own conversation: as ever.
    expect(publishes(planFor(["https://github.com/acme/core"], [], "repo"), "acme/core")).toBe("tenant");
    // Several under a tenant's right: none (it reads as anyone would).
    expect(publishes(planFor(["https://github.com/acme/core", "https://github.com/acme/site"], [], "repo"), "acme/core")).toBeUndefined();
  });

  it("only ever narrows as work goes on: what earlier work was given stays as it was, and those added are as prepared", () => {
    const earlier = planFor(["https://github.com/acme/core"], ["acme/core"]);
    const later = planFor(["https://github.com/acme/core", "https://github.com/acme/infra"], ["acme/core", "acme/infra"], undefined, ["acme/core", "acme/infra"]);
    const merged = merge(earlier, later);
    expect(publishes(merged, "acme/core")).toBeUndefined();
    expect(publishes(merged, "acme/infra")).toBe("person");
  });

  it("is read back as it was kept, and a kept plan that says something else of it is not taken", () => {
    const kept = JSON.parse(JSON.stringify(planFor(["https://github.com/acme/core"], ["acme/core"], undefined, ["acme/core"])));
    expect(publishes(readPlan(kept, ["acme/core"]), "acme/core")).toBe("person");
    expect(publishes(readPlan({ repos: { "acme/core": { by: "person", publish: "yes" } } }, ["acme/core"]), "acme/core")).toBeUndefined();
    expect(publishes(readPlan({ repos: { "acme/core": { by: "tenant", right: "repo", publish: "yes" } } }, ["acme/core"]), "acme/core")).toBeUndefined();
  });

  it("is decided for each repository by itself, the tenant's one too; and a plan kept before that is read as it meant (push on the plan: the tenant's one repository)", () => {
    // Kept as it is decided now: for each.
    expect(planFor(["https://github.com/acme/core"], [], "repo")).toEqual({ repos: { "acme/core": { by: "tenant", right: "repo", publish: true } } });
    expect(publishes(readPlan({ repos: { "acme/core": { by: "tenant", right: "repo" } } }, ["acme/core"]), "acme/core")).toBeUndefined();
    // Kept before: push on the plan says it of the tenant's one repository, and of nothing else.
    expect(publishes(readPlan({ repos: { "acme/core": { by: "tenant", right: "link:v1" } }, push: true }, ["acme/core"]), "acme/core")).toBe("tenant");
    expect(publishes(readPlan({ repos: { "acme/core": { by: "tenant", right: "link:v1", publish: true } }, push: false }, ["acme/core"]), "acme/core")).toBeUndefined();
    expect(publishes(readPlan({ repos: { "acme/core": { by: "person", publish: true } }, push: false }, ["acme/core"]), "acme/core")).toBe("person");
    // Several under a tenant's right, kept with push: none (each reads as anyone would).
    expect(readPlan({ repos: { "acme/core": { by: "tenant", right: "repo" }, "acme/site": { by: "tenant", right: "repo" } }, push: true }, [])).toEqual({ repos: { "acme/core": { by: "anyone" }, "acme/site": { by: "anyone" } } });
  });
});
