import type { LinkProblem, LinkChallenge, WebLinkRoutes } from "./web-contract";
import type { WebIdentityResponse } from "../person-identity";

export const LINK_LIFETIME = 5 * 60_000;
export const LIMIT_WINDOW = 10 * 60_000;
export const unavailable: WebIdentityResponse = {
  linking: "unavailable",
  link: { state: "none" },
  linked_entry_kinds: [],
};

export type LinkPhase = "issued" | "claimed_dm" | "confirmed_dm" | "linked" | "refused" | "cancelled";
export type BrowserAction =
  | { kind: "status" | "issue" }
  | { kind: "list"; after: number }
  | { kind: "challenge"; attempt?: string }
  | { kind: "confirm" | "cancel"; attempt: string; history?: boolean }
  | { kind: "history"; generation: number; enabled: boolean }
  | { kind: "unlink"; generation: number }
  | { kind: "remove"; link: string; generation: number };
export type ChatAction =
  | { kind: "claim"; code: string }
  | { kind: "confirm" | "refuse"; attempt: string }
  | { kind: "unlink"; generation: number }
  | { kind: "invalid" }
  | { kind: "exposed"; codes: string[] }
  | { kind: "clarify" };

export type WebPerson = { person: string; email: string; session: string };
type ResponseBody =
  | WebIdentityResponse
  | LinkProblem
  | LinkChallenge
  | WebLinkRoutes["POST /code"]["response"]
  | WebLinkRoutes["GET /admin"]
  | { state: "unlinked" | "cancelled" };
export type LinkResponse = { status: number; body: ResponseBody; generation?: number };
export const problem = (status: number, error: Exclude<LinkProblem["error"], "retry_later">): LinkResponse => ({
  status,
  body: { error },
});
export const WEB_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
export function newCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => WEB_CODE_ALPHABET[x & 31]).join("");
}
export function normalizeCode(code: string): string | null {
  const text = code.toUpperCase();
  if (!/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(text)) return null;
  const plain = text.replaceAll("-", "");
  return [...plain].every((ch) => WEB_CODE_ALPHABET.includes(ch)) ? plain : null;
}

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const codeToken = /(?<![a-z0-9_-])[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}(?![a-z0-9_-])/gi;
export const MAX_CODE_CANDIDATES = 5;
/** Bound both parsing and signing work for a message containing several grouped tokens. */
export function linkCodes(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(codeToken)) {
    found.add(match[0].toUpperCase().replaceAll("-", ""));
    if (found.size === MAX_CODE_CANDIDATES) break;
  }
  return [...found];
}
export function compactLinkCode(text: string): string | null {
  return /^[A-HJ-NP-Z2-9]{12}$/i.test(text) ? text.toUpperCase() : null;
}
export function plainLinkReply(text: string) {
  const m = /^(确认|拒绝|confirm|refuse)(关联)?[。.!！]?$/i.exec(text.trim());
  return m
    ? { kind: /^(确认|confirm)$/i.test(m[1]) ? ("confirm" as const) : ("refuse" as const), specific: !!m[2] }
    : null;
}

export function parseLinkCommand(text: string): ChatAction | null {
  const words = text.trim().split(/\s+/);
  if (words.length === 1 && normalizeCode(words[0])) return { kind: "claim", code: words[0] };
  if (words[0].toLowerCase() !== "/link") return null;
  if (words.length === 2) return { kind: "claim", code: words[1] };
  if (words.length === 3 && (words[1] === "confirm" || words[1] === "refuse") && uuid.test(words[2]))
    return { kind: words[1], attempt: words[2] };
  if (words.length === 3 && words[1] === "unlink" && /^[1-9][0-9]{0,14}$/.test(words[2]))
    return { kind: "unlink", generation: Number(words[2]) };
  return { kind: "invalid" };
}
