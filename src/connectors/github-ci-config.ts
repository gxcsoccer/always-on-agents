import { parseDocument } from "yaml";
import type { Env } from "../env";
import type { Get } from "./github-reviewers";
import { readCiObjectId } from "../git-object-id";

import { ciRollout } from "./github-ci-rollout";

/** Repair is a second deployment decision for the same repository and current intake epoch. */
export function ciRepairRollout(env: Env, tenant: string, repo: string, id: number) {
  const intake = ciRollout(env, tenant, repo, id);
  if (!intake?.handover || !env.GITHUB_CI_REPAIR) return;
  try {
    const entries: unknown = JSON.parse(env.GITHUB_CI_REPAIR);
    if (!Array.isArray(entries)) return;
    const matches = entries.filter(
      (r) => r?.tenant === tenant && r.id === id && typeof r.repo === "string" && r.repo.toLowerCase() === repo.toLowerCase(),
    );
    if (matches.length !== 1) return;
    const entry = matches[0];
    if (entry.epoch !== intake.epoch || !["prepare", "push"].includes(entry.stage)) return;
    return { ...intake, push: entry.stage === "push" };
  } catch {
    return;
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
export const defaultCiRules = (): CiRules => ({
  auto: true,
  wait_for: [],
  ignore: [],
  protected_paths: [],
  max_rounds: 5,
  instructions: "",
});

export function parseCiRules(text: string, blob: string): CiRules {
  const rules = defaultCiRules();
  const invalid = () => ({ ...defaultCiRules(), invalid: blob });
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
  if (got.status === 404) return defaultCiRules();
  const f = got.body as Record<string, unknown> | null;
  const blob = readCiObjectId(f?.sha);
  if (
    got.status !== 200 ||
    !f ||
    !blob ||
    f.type !== "file" ||
    f.encoding !== "base64" ||
    typeof f.content !== "string" ||
    f.content.length > 128_000
  )
    return;
  try {
    const bytes = Uint8Array.from(atob(f.content.replace(/\s/g, "")), (x) => x.charCodeAt(0));
    return parseCiRules(new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n/g, "\n"), blob);
  } catch {
    return;
  }
}
