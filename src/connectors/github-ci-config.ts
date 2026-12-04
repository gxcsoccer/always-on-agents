import { parseDocument } from "yaml";
import type { Env } from "../env";
import type { Get } from "./github-reviewers";
import { commitSha } from "./github-ci-events";

/** Deployment rollout selects a registered tenant/repository by immutable id.
 * Use a fresh epoch for each activation; buffered deliveries cannot cross it. */
export function ciRollout(env: Env, tenant: string, repo: string, repoId: number) {
  if (!env.GITHUB_CI_FOLLOWUP || !Number.isSafeInteger(repoId) || repoId <= 0) return;
  try {
    const rows: unknown = JSON.parse(env.GITHUB_CI_FOLLOWUP);
    if (!Array.isArray(rows)) return;
    const entries = rows.filter((x) => x?.tenant === tenant && x.id === repoId && x.repo?.toLowerCase() === repo.toLowerCase());
    if (entries.length !== 1) return;
    const r = entries[0];
    if (typeof r.epoch !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(r.epoch)) return;
    if (![undefined, "on", "forbid"].includes(r.org) || ![undefined, "on", "off", "forbid"].includes(r.mode)) return;
    const allowed = r.org !== "forbid" && r.mode !== "forbid";
    return {
      epoch: r.epoch as string,
      automatic: allowed && (r.mode ?? r.org) === "on",
      handover: allowed,
      fix: allowed && r.fix === true,
      push: allowed && r.fix === true && r.push === true,
    };
  } catch {
    return;
  }
}

export function ciSites(env: Env): { tenant: string; repo: string; id: number }[] {
  try {
    const entries: unknown = JSON.parse(env.GITHUB_CI_FOLLOWUP || "[]");
    return Array.isArray(entries)
      ? entries
          .filter(
            (x) =>
              x &&
              typeof x.tenant === "string" &&
              /^[a-z0-9][a-z0-9-]{0,39}$/.test(x.tenant) &&
              typeof x.repo === "string" &&
              /^[\w.-]+\/[\w.-]+$/.test(x.repo) &&
              ciRollout(env, x.tenant, x.repo, x.id),
          )
          .map((x) => ({ tenant: x.tenant, repo: x.repo.toLowerCase(), id: x.id }))
      : [];
  } catch {
    return [];
  }
}

export type CiRules = {
  auto: boolean;
  wait_for: string[];
  ignore: string[];
  protected_paths: string[];
  max_rounds: number;
  instructions: string;
  invalid?: string;
};
const defaults = (): CiRules => ({ auto: true, wait_for: [], ignore: [], protected_paths: [], max_rounds: 5, instructions: "" });

export function parseCiRules(text: string, blob: string): CiRules {
  const rules = defaults();
  const invalid = () => ({ ...defaults(), invalid: blob });
  if (!text.startsWith("---\n")) return { ...rules, instructions: text };
  const end = /^---[ \t]*$/gm;
  end.lastIndex = 4;
  const match = end.exec(text);
  if (!match) return invalid();
  try {
    const doc = parseDocument(text.slice(4, match.index), { schema: "core", strict: true });
    if (doc.errors.length || doc.warnings.length) return invalid();
    const value = doc.toJS({ maxAliasCount: 0 }) ?? {};
    if (typeof value !== "object" || Array.isArray(value)) return invalid();
    for (const [field, raw] of Object.entries(value)) {
      if (field === "auto" && typeof raw === "boolean") rules.auto = raw;
      else if (field === "max_rounds" && typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0)
        rules.max_rounds = Math.min(raw, rules.max_rounds);
      else if (field === "wait_for" || field === "ignore" || field === "protected_paths") {
        if (!Array.isArray(raw) || raw.length > 100 || !raw.every((x) => typeof x === "string" && x.length && x.length <= 256))
          return invalid();
        rules[field] = [...new Set<string>(raw)];
      } else return invalid();
    }
    if (rules.wait_for.some((v) => rules.ignore.includes(v))) return invalid();
    rules.instructions = text.slice(match.index + match[0].length).trim();
    return rules;
  } catch {
    return invalid();
  }
}

export async function readCiRules(get: Get, repo: string, id: number): Promise<CiRules | undefined> {
  const base = "/repos/" + repo;
  const meta = await get(base);
  if (meta === "unreachable" || meta.status !== 200) return;
  const r = meta.body as Record<string, unknown> | null;
  if (r?.id !== id || typeof r.default_branch !== "string" || !r.default_branch) return;
  const got = await get(base + "/contents/.aoa/ci.md?ref=" + encodeURIComponent(r.default_branch));
  if (got === "unreachable") return;
  if (got.status === 404) return defaults();
  const f = got.body as Record<string, unknown> | null;
  if (
    got.status !== 200 ||
    !f ||
    !commitSha(f.sha) ||
    f.type !== "file" ||
    f.encoding !== "base64" ||
    typeof f.content !== "string" ||
    f.content.length > 128_000
  )
    return;
  try {
    const bytes = Uint8Array.from(atob(f.content.replace(/\s/g, "")), (x) => x.charCodeAt(0));
    return parseCiRules(new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n"), String(f.sha));
  } catch {
    return;
  }
}
