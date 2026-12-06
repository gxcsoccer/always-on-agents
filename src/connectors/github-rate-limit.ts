/**
 * Whether GitHub is holding a request off (the one classifier of every read path, and of an undo's look at its
 * repository): a 429; a 403 that says so by its headers (nothing left, or when to come back); or a 403 whose message
 * says a rate limit was exceeded, as GitHub words its secondary limits, whatever the headers
 * (https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#exceeding-the-rate-limit).
 */
export function heldOff(response: Response, body?: unknown): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")) return true;
  const message = String((body as { message?: unknown } | null)?.message ?? "");
  return /rate limit/i.test(message);
}

export function retryAt(response: Response, text: string): number | undefined {
  if (response.ok) return undefined;
  const after = Number(response.headers.get("retry-after"));
  const reset = response.headers.get("x-ratelimit-remaining") === "0" ? Number(response.headers.get("x-ratelimit-reset")) * 1_000 : NaN;
  // GitHub's own time where it gives one. Throttled without one (a secondary rate limit), its
  // guidance is to wait at least a minute. An ordinary refusal, such as a missing permission, is
  // not slowed down.
  const throttled = response.status === 429 || (response.status === 403 && /secondary rate limit|abuse detection/i.test(text));
  return Number.isFinite(after) && after > 0 ? Date.now() + after * 1_000 : Number.isFinite(reset) && reset > Date.now() ? reset : throttled ? Date.now() + SECONDARY_LIMIT_WAIT_MS : undefined;
}

const SECONDARY_LIMIT_WAIT_MS = 60_000;

export function throttledWrite(response: Response, body: unknown) {
  const message = (body as {message?: unknown} | null)?.message;
  // GitHub can include quota headers on ordinary permission failures too.
  if (response.status !== 429 && !(response.status === 403 && typeof message === "string" &&
      /\b(?:secondary rate limit|(?:api )?rate limit (?:exceeded|reached)|abuse detection(?: mechanism)?)\b/i.test(message))) return;
  const retryAfter = response.headers.get("retry-after");
  const date = retryAfter && !Number.isFinite(Number(retryAfter)) ? Date.parse(retryAfter) : NaN;
  const retry = retryAt(response, String((body as {message?: unknown} | null)?.message ?? ""));
  return {state: "not_sent" as const, why: "GitHub rate limited the write", status: response.status,
    retryAt: Math.max(Date.now() + 30_000, Number.isFinite(date) ? date : retry ?? Date.now() + SECONDARY_LIMIT_WAIT_MS)};
}
