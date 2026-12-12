import { describe, expect, it } from "vitest";
import { declarationBundles } from "../src/agent.config";
import { workflowToolDescription } from "../src/brain/workflow-tools";
import { compileCatalog, type Catalog } from "../src/connectors/declarations/compile";
import { digest } from "../src/connectors/declarations/content";
import { githubPublicTools } from "../src/connectors/github-declarations";
import {
  DECLARATION_REVISIONS,
  type DeclarationRevisionSnapshot,
} from "./fixtures/declaration-revisions";

export async function computeDeclarationRevisions(
  catalog: Catalog,
): Promise<Record<string, DeclarationRevisionSnapshot>> {
  const result: Record<string, DeclarationRevisionSnapshot> = {};
  const ghPublic = githubPublicTools();

  for (const entry of catalog.bundles) {
    const connector = entry.bundle.connector;
    for (const decl of entry.bundle.declarations) {
      const id = `${connector}:${decl.kind}:${decl.key}`;
      const payload: Record<string, unknown> = { decl };

      if (decl.kind === "tool") {
        payload.workflowDescription = workflowToolDescription({
          pin: { connector, key: decl.key, revision: decl.revision, digest: entry.digest },
          decl,
          name: "tool_0",
        });
        if (connector === "github") {
          const match = ghPublic.find(
            ({ tool, declaration }) =>
              declaration.kind === "tool" && declaration.keys.includes(decl.key) && tool.name === decl.key,
          );
          payload.publicTool = match
            ? {
                name: match.tool.name,
                effect: match.tool.effect,
                parameters: match.tool.parameters,
                keys: match.declaration.keys,
              }
            : null;
        }
      }

      if (decl.kind === "skill") {
        payload.files = Object.fromEntries(
          Object.entries(decl.files).map(([lang, path]) => [lang, entry.files[path]]),
        );
      }

      result[id] = {
        revision: decl.revision,
        semanticDigest: await digest(payload),
      };
    }
  }

  return Object.fromEntries(Object.entries(result).sort(([a], [b]) => a.localeCompare(b)));
}

export function diffDeclarationRevisions(
  expected: Record<string, DeclarationRevisionSnapshot>,
  actual: Record<string, DeclarationRevisionSnapshot>,
): string[] {
  const errors: string[] = [];
  const allIds = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort();

  for (const id of allIds) {
    const prev = expected[id];
    const curr = actual[id];
    if (!prev && curr) {
      errors.push(
        `New declaration "${id}" (v${curr.revision}, digest ${curr.semanticDigest}). Record it in test/fixtures/declaration-revisions.ts.`,
      );
      continue;
    }
    if (prev && !curr) {
      errors.push(
        `Removed declaration "${id}" (was v${prev.revision}). Removing a live declaration breaks pinned workflows; update test/fixtures/declaration-revisions.ts intentionally if this removal is deliberate.`,
      );
      continue;
    }
    if (!prev || !curr) continue;
    if (curr.revision < prev.revision) {
      errors.push(
        `Declaration "${id}" revision regressed from v${prev.revision} to v${curr.revision}. Revisions must be monotonically increasing.`,
      );
    } else if (curr.revision === prev.revision && curr.semanticDigest !== prev.semanticDigest) {
      errors.push(
        `Semantic contract for "${id}" changed without bumping revision (still v${curr.revision}). Bump revision in the connector bundle so active workflows pause for re-confirmation, then update test/fixtures/declaration-revisions.ts (new digest: ${curr.semanticDigest}).`,
      );
    } else if (curr.revision > prev.revision) {
      errors.push(
        `Declaration "${id}" bumped from v${prev.revision} to v${curr.revision}. Update test/fixtures/declaration-revisions.ts with { revision: ${curr.revision}, semanticDigest: "${curr.semanticDigest}" }.`,
      );
    }
  }

  return errors;
}

describe("connector declaration revision contract", () => {
  it("enforces bumping declaration revision whenever any semantic contract changes", async () => {
    const catalog = await compileCatalog(declarationBundles);
    const actual = await computeDeclarationRevisions(catalog);
    const errors = diffDeclarationRevisions(DECLARATION_REVISIONS, actual);
    expect(errors, errors.join("\n")).toEqual([]);
  });

  it("flags unbumped schema, description, tier, or identity changes while ignoring pure adapter digest bumps", async () => {
    const catalog = await compileCatalog(declarationBundles);
    const baseline = await computeDeclarationRevisions(catalog);

    // 1. Pure adapter/bundle digest change (implementation bug fix) leaves every semantic digest untouched.
    const digestOnlyCatalog: Catalog = {
      ...catalog,
      bundles: catalog.bundles.map((b) => ({ ...b, digest: "bugfix-" + b.digest, adapterDigest: "bugfix-" + b.adapterDigest })),
    };
    expect(diffDeclarationRevisions(baseline, await computeDeclarationRevisions(digestOnlyCatalog))).toEqual([]);

    // 2. Changing a tool's input schema, description, tier, or identities without bumping revision must fail.
    const mutateGithubRead = (mutator: (decl: Record<string, unknown>) => Record<string, unknown>): Catalog => ({
      ...catalog,
      bundles: catalog.bundles.map((b) =>
        b.bundle.connector !== "github"
          ? b
          : {
              ...b,
              bundle: {
                ...b.bundle,
                declarations: b.bundle.declarations.map((d) =>
                  d.kind === "tool" && d.key === "github_read"
                    ? (mutator(structuredClone(d) as unknown as Record<string, unknown>) as typeof d)
                    : d,
                ),
              },
            },
      ),
    });

    const schemaChange = mutateGithubRead((d) => ({
      ...d,
      input: { ...(d.input as Record<string, unknown>), required: ["repo", "what", "path"] },
    }));
    expect(
      diffDeclarationRevisions(baseline, await computeDeclarationRevisions(schemaChange))[0],
    ).toContain("changed without bumping revision");

    const descChange = mutateGithubRead((d) => ({
      ...d,
      description: { en: "Changed description", "zh-CN": "修改后的说明" },
    }));
    expect(
      diffDeclarationRevisions(baseline, await computeDeclarationRevisions(descChange))[0],
    ).toContain("changed without bumping revision");

    const tierChange = mutateGithubRead((d) => ({ ...d, tier: "lowWrite" }));
    expect(
      diffDeclarationRevisions(baseline, await computeDeclarationRevisions(tierChange))[0],
    ).toContain("changed without bumping revision");

    const identityChange = mutateGithubRead((d) => ({ ...d, identities: ["personalOAuth"] }));
    expect(
      diffDeclarationRevisions(baseline, await computeDeclarationRevisions(identityChange))[0],
    ).toContain("changed without bumping revision");

    // 3. Bumping revision alongside a semantic change asks only for the new snapshot entry (not an unbumped error).
    const bumpedChange = mutateGithubRead((d) => ({ ...d, tier: "lowWrite", revision: Number(d.revision) + 1 }));
    expect(
      diffDeclarationRevisions(baseline, await computeDeclarationRevisions(bumpedChange))[0],
    ).toContain("bumped from v1 to v2");
  });
});
