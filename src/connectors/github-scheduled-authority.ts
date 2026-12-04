import type { linkedNow } from "./github-app";
import type { GrantBasis } from "./types";

export type AuthoritySource = "repository" | "chat link" | "chat" | "installation" | "authorisation" | "chat app" | "sandbox plan";
export type ItemVerdict =
  | { state: "yes"; source: AuthoritySource }
  | { state: "later"; source: AuthoritySource }
  | { state: "no"; source: AuthoritySource; why: string };

export type ItemChange = Extract<ItemVerdict, { state: "no" }> & { repo: string };

export function membershipVerdict(observed: "yes" | "gone" | "outside" | "unknown"): ItemVerdict {
  if (observed === "unknown") return { state: "later", source: "chat" };
  if (observed !== "yes") return { state: "no", source: "chat", why: "membership changed" };
  return { state: "yes", source: "chat" };
}

export function repositoryVerdict(expected: number, observed: number | "unknown"): ItemVerdict {
  if (observed === "unknown") return { state: "later", source: "repository" };
  return observed === expected ? { state: "yes", source: "repository" } : { state: "no", source: "repository", why: "name moved" };
}

export function bindingVerdict(repoId: number, expected: Extract<GrantBasis, { kind: "chat-bound" }>, link: Awaited<ReturnType<typeof linkedNow>>): ItemVerdict {
  if (link === "unknown") return { state: "later", source: "chat link" };
  if (typeof link === "string") return { state: "no", source: "chat link", why: "chat link gone" };
  if (link.under !== expected.under || link.installation !== expected.installation || link.repo_id !== repoId) {
    return { state: "no", source: "chat link", why: "chat link changed" };
  }
  return { state: "yes", source: "chat link" };
}

type Grant = { account: number; generation: number; mark: string };
type GrantRead = Grant | "later" | "unreachable" | "no_access" | "unauthorised" | "other_account";

/** A reminder follows its setter's account. A personal watch freezes a particular grant as well. */
export function personalVerdict(expected: Pick<Grant, "account"> | Grant, read: GrantRead): ItemVerdict {
  const source = "authorisation";
  if (read === "later" || read === "unreachable") return { state: "later", source };
  if (read === "no_access") return { state: "no", source, why: "cannot read it now" };
  if (read === "unauthorised") return { state: "no", source, why: "authorisation refused" };
  if (read === "other_account" || read.account !== expected.account) return { state: "no", source, why: "another account" };
  if ("generation" in expected && (read.generation !== expected.generation || read.mark !== expected.mark)) {
    return { state: "no", source, why: "authorisation refused" };
  }
  return { state: "yes", source };
}
