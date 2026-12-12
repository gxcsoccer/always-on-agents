/**
 * Read-only, non-identity operational Linker for verified repositories.
 *
 * Discovers `owns` relationships from trusted default-branch ownership files (`.github/CODEOWNERS`)
 * using the repository's read-only installation token, validates every proposal through
 * `validateProposedLink`, and stores accepted `proposed` edges in the Registry DO.
 *
 * Security invariants:
 *  - NEVER reads or trusts public issue/PR comments as link evidence.
 *  - NEVER infers or emits `same_person` links (strictly reserved for `person_links`).
 *  - Uses `redirect: "manual"` per Workers runtime / CI fetch rules.
 */

import type { Env } from "../env";
import { githubFetch } from "../connectors/github-call";
import { githubTokenFor } from "../connectors/github-app";
import { registry } from "../registry";
import type { OntologyLink, ProposedLinkInput } from "./types";

const API = "https://api.github.com";
const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"] as const;

export interface CodeownerRule {
  pattern: string;
  owners: string[];
  line: string;
}

/** Deterministic parser for standard GitHub CODEOWNERS syntax (extracts @handles only; ignores emails to avoid PII). */
export function parseCodeowners(content: string): CodeownerRule[] {
  const rules: CodeownerRule[] = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const withoutComment = trimmed.replace(/\s+#.*$/, "").trim();
    const parts = withoutComment.split(/\s+/);
    if (parts.length < 2) continue;
    const pattern = parts[0];
    const owners = parts
      .slice(1)
      .filter((tok) => /^@[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(tok))
      .map((tok) => tok.slice(1).toLowerCase());
    if (owners.length > 0) {
      rules.push({ pattern, owners: [...new Set(owners)], line: withoutComment.slice(0, 180) });
    }
  }
  return rules;
}

function decodeGithubBase64(b64: string): string {
  const clean = b64.replace(/\s+/g, "");
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

const CODEOWNERS_TIMEOUT_MS = 4_000;

/**
 * Reads default-branch CODEOWNERS (trusted_internal) for a verified repository and returns
 * grounded `owns` link proposals without persisting them. Callers persist only after preview
 * creation succeeds so failed drafts never leave orphan links in the Registry DO.
 */
export async function readRepoOwnershipProposals(
  env: Env,
  tenant: string,
  repo: string,
  repoId: number,
  installation?: string,
): Promise<{ proposals: ProposedLinkInput[]; rawMap: Record<string, string> }> {
  const normalizedRepo = repo.toLowerCase();
  const tok = installation ? await githubTokenFor(env, tenant, normalizedRepo, "read", installation, repoId) : undefined;
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "always-on-agents",
    "x-github-api-version": "2022-11-28",
  };
  if (tok?.token) headers.authorization = `Bearer ${tok.token}`;

  // Fetch all three canonical CODEOWNERS locations in parallel with a tight timeout so repos
  // without CODEOWNERS do not stall workflow preview generation with 3 serial 404 round-trips.
  const lookups = await Promise.all(
    CODEOWNERS_PATHS.map(async (path): Promise<{ path: string; content: string } | undefined> => {
      try {
        const res = await githubFetch(
          `${API}/repos/${normalizedRepo}/contents/${path}`,
          { method: "GET", headers, redirect: "manual", signal: AbortSignal.timeout(CODEOWNERS_TIMEOUT_MS) },
          { entry: "brain", credential: tok ? "installation" : "anonymous" },
        );
        if (res.status !== 200) return undefined;
        const body = (await res.json()) as { content?: string; encoding?: string };
        if (typeof body.content === "string" && body.encoding === "base64") {
          return { path, content: decodeGithubBase64(body.content) };
        }
        if (typeof body.content === "string") {
          return { path, content: body.content };
        }
      } catch {
        /* best-effort discovery; never blocks workflow creation */
      }
      return undefined;
    }),
  );
  // Preserve GitHub's canonical priority order: .github/CODEOWNERS > CODEOWNERS > docs/CODEOWNERS.
  const matched = lookups.find((item): item is { path: string; content: string } => item !== undefined);
  const foundPath = matched?.path;
  const content = matched?.content;

  if (!content || !foundPath) return { proposals: [], rawMap: {} };
  const rules = parseCodeowners(content);
  if (!rules.length) return { proposals: [], rawMap: {} };

  const toolCallId = `codeowners:${normalizedRepo}:${foundPath}`;
  const proposals: ProposedLinkInput[] = [];
  for (const rule of rules.slice(0, 12)) {
    for (const owner of rule.owners.slice(0, 4)) {
      proposals.push({
        from: `github:user/${owner}`,
        relation: "owns",
        to: `github:repo/${normalizedRepo}`,
        scopeNote: rule.pattern,
        confidence: 0.95,
        discoveredBy: "deterministic_host",
        evidence: [
          {
            toolCallId,
            toolName: "github_read_codeowners",
            trustLevel: "trusted_internal",
            quote: rule.line,
          },
        ],
      });
    }
  }

  return { proposals, rawMap: { [toolCallId]: content } };
}

/**
 * Reads default-branch CODEOWNERS (trusted_internal) for a verified repository and persists
 * grounded `owns` operational links in the Registry DO. Fails softly on 404/network issues.
 */
export async function discoverRepoOwnershipLinks(
  env: Env,
  tenant: string,
  repo: string,
  repoId: number,
  installation?: string,
): Promise<OntologyLink[]> {
  const { proposals, rawMap } = await readRepoOwnershipProposals(env, tenant, repo, repoId, installation);
  if (!proposals.length) return [];
  const result = await registry(env).upsertOntologyLinks(tenant, proposals, rawMap);
  return result.accepted;
}
