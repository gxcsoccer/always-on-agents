import { CompactEncrypt, compactDecrypt } from "jose";
import type { Env } from "../env";
import { scopeName } from "../events";
import { digest } from "../web/accounts";
import { registry } from "../registry";
import type { HistoryPosition, SharedMessage, SourceRead } from "./history-source";

type Cursor = { version: [number, number] } & (
  | { before: HistoryPosition & { source: "web" | "feishu" } }
  | { after: [number, number] }
);
const encode = new TextEncoder();
async function cursorKey(secret: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(secret)));
}
async function pack(cursor: Cursor, key: Uint8Array) {
  return new CompactEncrypt(encode.encode(JSON.stringify(cursor)))
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .encrypt(key);
}
function order(a: SharedMessage, b: SharedMessage) {
  return (
    a.at - b.at ||
    (a.source < b.source ? -1 : a.source > b.source ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}
const stale = { status: 409, body: { error: "history_changed" } } as const;

/** Only the server resolves the second entry. Recheck session, membership, link and consent after the two source reads. */
export async function linkedHistoryPage(
  env: Env,
  tenant: string,
  person: string,
  session: string,
  direction: "after" | "before",
  position: string | null,
) {
  const reg = registry(env);
  const viewer = { issuer: "web", realm: tenant, subject: person };
  const live = () => reg.privateHistoryLink(tenant, viewer);
  const web = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: person }));
  const partial = async () => {
    // Discard any cached remote page. A fresh native page uses only the signed-in web entry.
    const native = await web.webHistory("before", null);
    const member = await reg.webViewer(session);
    if (member?.person !== person || !member.agents.some((a) => a.id === tenant))
      return { status: 401, body: { error: "session_expired" } };
    return { status: 200, body: { messages: native.messages, more: false, partial: true } };
  };
  let link;
  try {
    link = await live();
  } catch {
    return partial();
  }
  if (!link) return position && !/^\d+$/.test(position) ? stale : null;
  if (!link.key) return partial();
  const key = await cursorKey(link.key);
  let cursor: Cursor | undefined;
  if (position !== null) {
    if (position.length > 1024) return stale;
    try {
      const { plaintext } = await compactDecrypt(position, key, {
        keyManagementAlgorithms: ["dir"],
        contentEncryptionAlgorithms: ["A256GCM"],
      });
      cursor = JSON.parse(new TextDecoder().decode(plaintext));
      if (!cursor || !(direction in cursor)) return stale;
    } catch {
      return stale;
    }
  }
  const positions = (source: "web" | "feishu"): SourceRead => {
    if (cursor && "after" in cursor) return { after: cursor.after[source === "web" ? 0 : 1] };
    if (!cursor || !("before" in cursor)) return { before: null };
    const { at, id, source: boundary } = cursor.before;
    // The source kind precedes the local message key in the ordering.
    return {
      before: {
        at,
        id:
          source === boundary
            ? source === "web"
              ? id
              : id.slice("feishu:".length)
            : source < boundary
              ? "\uffff"
              : "",
      },
    };
  };
  const dm = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: link.entry.subject }));
  const proof = { consent: await digest(link.key), revision: await web.sharedContentRevision() };
  const [local, other] = await Promise.allSettled([
    web.nativeWebHistory(positions("web")),
    dm.privateHistorySource(link.entry, positions("feishu"), 50, proof),
  ]);
  const member = await reg.webViewer(session);
  if (member?.person !== person || !member.agents.some((a) => a.id === tenant))
    return { status: 401, body: { error: "session_expired" } };
  try {
    const current = await live();
    if (current?.key === null) return partial();
    if (current?.key !== link.key) return stale;
  } catch {
    return partial();
  }
  if (local.status === "rejected" || other.status === "rejected") return partial();
  const left = local.value,
    right = other.value;
  const version: [number, number] = [left.version, right.version];
  const revisions = await Promise.allSettled([
    web.sharedHistoryRevision(),
    dm.sharedHistoryRevision(),
  ]);
  const [webRev, dmRev] = revisions;
  if (webRev.status !== "fulfilled" || dmRev.status !== "fulfilled") return partial();
  if (webRev.value !== left.version || dmRev.value !== right.version || left.contentVersion !== proof.revision)
    return stale;
  if (cursor && cursor.version.some((v, i) => v !== version[i])) return stale;
  const webMessages: SharedMessage[] = left.messages.map((m) => ({ ...m, source: "web" }));
  const incremental = !!cursor && "after" in cursor;
  // Consume prefixes in each source's arrival order even when a new delivery has an older timestamp.
  const webCount = incremental
    ? Math.min(webMessages.length, Math.max(25, 50 - right.messages.length))
    : webMessages.length;
  const dmCount = incremental
    ? Math.min(right.messages.length, 50 - webCount)
    : right.messages.length;
  const items = [...webMessages.slice(0, webCount), ...right.messages.slice(0, dmCount)].sort(
    order,
  );
  const messages = items.slice(-50),
    oldest = messages[0];
  const after: [number, number] =
    cursor && "after" in cursor
      ? [
          webMessages[webCount - 1]?.seq ?? cursor.after[0],
          right.messages[dmCount - 1]?.seq ?? cursor.after[1],
        ]
      : [left.high, right.high];
  return {
    status: 200,
    body: {
      messages,
      more:
        left.more ||
        right.more ||
        items.length > 50 ||
        webCount < webMessages.length ||
        dmCount < right.messages.length,
      after: await pack({ version, after }, key),
      before: oldest
        ? await pack(
            { version, before: { source: oldest.source, id: oldest.id, at: oldest.at } },
            key,
          )
        : null,
    },
  };
}
