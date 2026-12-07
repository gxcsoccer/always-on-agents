import type { ChatIssuer, WebIdentityResponse } from "../person-identity";

/** Relative to /v1/web/agents/{agent}/identity. JSON POSTs use the existing same-origin web session and X-AOA-Web: 1.
 * Times are Unix milliseconds. Keep the one-time code in page memory only. No route accepts a code from the browser. */
export type IssueLinkCode = { attempt: string; code: string; expires_at: number };
export type LinkAttemptRequest = { attempt: string };
export type LinkChallenge =
  | { state: "waiting" | "refused" | "cancelled"; attempt: string; expires_at: number }
  | { state: "awaiting_browser"; attempt: string; expires_at: number; display_name: string }
  | { state: "expired" | "linked" };
export type LinkProblem =
  | { error: "retry_later"; retry_at: number }
  | {
      error:
        | "expired"
        | "refused"
        | "cancelled"
        | "not_confirmed"
        | "already_linked"
        | "linking_unavailable"
        | "not_found"
        | "invalid_link_request"
        | "chat_verification_unavailable";
    };
export type LinkAdminPage = {
  links: {
    link: string;
    generation: number;
    linked_at: number;
    web_label: string;
    chat_label: string;
    entry_kinds: ["web", ChatIssuer];
  }[];
  next: number | null;
};

/** GET challenge with no attempt resumes the originating browser's current attempt, without re-displaying the code.
 * A blind lookup, another session, or an unknown handle returns 404. A chat refusal never returns a label.
 * Poll at most once per 3 seconds; honor retry_at on a 429. Linked status and successful confirmation carry
 * a quoted generation in ETag. Personal unlink requires that generation via If-Match or JSON. A missing
 * generation is 400; a stale generation returns 200 unlinked and leaves later links intact.
 * The admin list supplies a tenant-local opaque link handle and generation. Both are required to remove it. */
export type WebLinkRoutes = {
  "GET /": WebIdentityResponse;
  "POST /code": { request: Record<string, never>; response: IssueLinkCode };
  "GET /challenge": LinkChallenge;
  "POST /confirm": { request: LinkAttemptRequest & {private_history?: boolean}; response: { state: "linked" } };
  "POST /cancel": { request: LinkAttemptRequest; response: { state: "cancelled" } };
  "POST /history": { request: { generation: number; enabled: boolean }; response: WebIdentityResponse };
  "POST /unlink": { request: { generation?: number }; response: { state: "unlinked" } };
  "GET /admin": LinkAdminPage;
  "POST /admin/remove": { request: { link: string; generation: number }; response: { state: "unlinked" } };
};

/** Confirm/cancel: 404 unknown or foreign attempt, 409 refused/cancelled/not_confirmed/already_linked,
 * 410 expired, 503 chat_verification_unavailable. Issue: 409 already_linked or 429 retry_later with retry_at.
 * Disabled: GET / reports linking=unavailable; subroutes return 404 linking_unavailable.
 * The common workbench layer handles 401 sign-in, 403 CSRF and generic 404 for missing tenant membership.
 * Browser refusal and cancellation are the same POST /cancel. Polling a refused/cancelled attempt returns 200;
 * an expired attempt returns 410 with state=expired for the originating session. */
