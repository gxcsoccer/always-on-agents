/**
 * The one way out to api.github.com (RFC #257 §11, step 1). It sends exactly what it was given, as `fetch` would, and
 * afterwards logs what the policy would have decided next to what happened (github-policy.ts). Nothing is refused
 * here yet: step 1 changes no behaviour. The log carries metadata only (route with values taken out, operation, tier,
 * credential kind, status), never a body, a query value or a token.
 */
import { shadowOf, type CallRecord } from "./github-policy";

export type CallMeta = { entry: CallRecord["entry"]; credential?: CallRecord["credential"] | "token"; context?: CallRecord["context"] };

const API = "https://api.github.com";

/** Like fetch, for a request to api.github.com; any other address is passed straight through, unlogged. */
export async function githubFetch(input: string | URL | Request, init: RequestInit | undefined, meta: CallMeta): Promise<Response> {
  const response = await fetch(input as RequestInfo, init);
  try {
    record(input, init, meta, response.status);
  } catch {
    // (The log is never a reason for a call to fail.)
  }
  return response;
}

function record(input: string | URL | Request, init: RequestInit | undefined, meta: CallMeta, status: number): void {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (`${url.protocol}//${url.host}` !== API) return;
  const method = init?.method ?? (input instanceof Request ? input.method : "GET");
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  const credential = meta.credential ?? (headers.has("authorization") ? "token" : "anonymous");
  let body: unknown;
  // Read only to tell what the request does (a review's event, a GraphQL document); never logged. Only a string body
  // given in `init` is read: a body inside a Request given as `input` is not (it could be read once only), so such a
  // write is classified by its method and path alone, and one whose effect is in its body logs as not classified.
  // Every caller passes its body in `init`.
  if (typeof init?.body === "string") {
    try {
      body = JSON.parse(init.body);
    } catch {
      body = undefined;
    }
  }
  console.log(JSON.stringify(shadowOf({ entry: meta.entry, method, path: url.pathname, body, credential: credential as CallRecord["credential"], status, ...(meta.context ? { context: meta.context } : {}) })));
}
