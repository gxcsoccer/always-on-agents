import type { WebIdentityResponse } from "../../../src/person-identity";
import type { LinkChallenge } from "../../../src/person-links/web-contract";

export function chatChannelName(configured: readonly string[] = []): string {
  return (configured.length === 1 && configured[0].trim()) || "聊天";
}

export type IdentityView =
  | {
      state:
        | "loading"
        | "unavailable"
        | "none"
        | "error"
        | "unverified"
        | "expired"
        | "refused"
        | "cancelled";
    }
  | { state: "locked"; retryAt: number }
  | { state: "linked"; name: string; generation?: number }
  | { state: "waiting"; attempt: string; expires: number; code?: string }
  | { state: "awaiting_browser"; attempt: string; expires: number; name: string };

export function identityGeneration(etag: string | null): number | undefined {
  const generation = Number(/^"(\d+)"$/.exec(etag ?? "")?.[1]);
  return Number.isSafeInteger(generation) && generation > 0 ? generation : undefined;
}

export function identityView(
  identity: WebIdentityResponse,
  etag: string | null,
): IdentityView | "resume" {
  if (identity?.linking === "unavailable") return { state: "unavailable" };
  if (identity?.linking !== "available" || !identity.link) return { state: "error" };
  switch (identity.link.state) {
    case "none":
      return { state: "none" };
    case "pending":
      return "resume";
    case "linked": {
      return {
        state: "linked",
        name: identity.link.display_name,
        generation: identityGeneration(etag),
      };
    }
    default:
      return { state: "error" };
  }
}

export function challengeView(
  challenge: LinkChallenge,
  previous?: IdentityView,
): IdentityView | "refresh" {
  switch (challenge.state) {
    case "linked":
      return "refresh";
    case "awaiting_browser":
      return {
        state: challenge.state,
        attempt: challenge.attempt,
        expires: challenge.expires_at,
        name: challenge.display_name,
      };
    case "waiting":
      return {
        state: "waiting",
        attempt: challenge.attempt,
        expires: challenge.expires_at,
        code:
          previous?.state === "waiting" && previous.attempt === challenge.attempt
            ? previous.code
            : undefined,
      };
    case "expired":
    case "refused":
    case "cancelled":
      return { state: challenge.state };
    default:
      return { state: "error" };
  }
}

export function remainingTime(until: number, now: number) {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function retryDelay(until: number, now: number) {
  const minutes = Math.ceil((until - now) / 60000);
  return minutes > 0 ? "约 " + minutes + " 分钟后可再试。" : "现在可以再试。";
}
