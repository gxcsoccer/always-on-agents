import { CompactEncrypt, compactDecrypt } from "jose";
import type { Env } from "../env";
import { scopeName } from "../events";
import { digest } from "../web/accounts";
import { registry } from "../registry";
import type { HistoryPosition, SourceRead } from "./history-source";

type Cursor = { webRevision: number; dmRevision: number } & (
  | { before: HistoryPosition }
  | { after: number }
);
const encode = new TextEncoder();
async function pack(cursor: Cursor, key: Uint8Array) {
  return new CompactEncrypt(encode.encode(JSON.stringify(cursor)))
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .encrypt(key);
}
const stale = { status: 409, body: { error: "history_changed" } } as const;
const missing = { status: 404, body: { error: "not_found" } } as const;
const unavailable = { status: 503, body: { error: "chat_verification_unavailable" } } as const;

/** A private channel page reads one source. The web revision validates DM replies that used web context. */
export async function privateChatPage(
  env: Env,
  tenant: string,
  person: string,
  session: string,
  direction: "after" | "before",
  position: string | null,
  capabilityOnly: boolean,
) {
  const reg = registry(env);
  const viewer = { issuer: "web", realm: tenant, subject: person };
  const live = () => reg.privateHistoryLink(tenant, viewer);
  try {
    const link = await live();
    if (!link) return missing;
    if (!link.key) return unavailable;
    if (capabilityOnly) return { status: 200, body: { available: true } };
    const key = new Uint8Array(await crypto.subtle.digest("SHA-256", encode.encode(link.key)));
    let cursor: Cursor | undefined;
    if (position !== null) {
      if (position.length > 1024) return stale;
      try {
        const { plaintext } = await compactDecrypt(position, key, {
          keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
        });
        cursor = JSON.parse(new TextDecoder().decode(plaintext));
        if (!cursor || !(direction in cursor) || !Number.isSafeInteger(cursor.dmRevision)) return stale;
      } catch {
        return stale;
      }
    }
    const web = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: person }));
    const dm = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: link.entry.subject }));
    const webRevision = await web.sharedContentRevision();
    const proof = { consent: await digest(link.key), revision: webRevision };
    const read: SourceRead = cursor ?? { before: null };
    const page = await dm.privateHistorySource(link.entry, read, 50, proof);
    const [member, current, webNow, dmNow] = await Promise.all([
      reg.webViewer(session), live(), web.sharedContentRevision(), dm.sharedHistoryRevision(),
    ]);
    if (member?.person !== person || !member.agents.some((a) => a.id === tenant))
      return { status: 401, body: { error: "session_expired" } };
    if (!current) return missing;
    if (!current.key) return unavailable;
    const dmRevision = page.version;
    if (current.key !== link.key || dmRevision !== dmNow || webRevision !== webNow) return stale;
    if (cursor && (cursor.dmRevision !== dmRevision || cursor.webRevision !== webRevision)) return stale;
    const version = { webRevision, dmRevision };
    // Advance the poll cursor in arrival order before sorting late deliveries by their display time.
    const after = cursor && "after" in cursor ? page.messages.at(-1)?.seq ?? cursor.after : page.high;
    const messages = page.messages.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const oldest = messages[0];
    const before = oldest && { at: oldest.at, id: oldest.id.slice(link.entry.issuer.length + 1) };
    return {
      status: 200,
      body: {
        messages,
        more: page.more,
        after: await pack({ ...version, after }, key),
        before: before ? await pack({ ...version, before }, key) : null,
      },
    };
  } catch {
    return unavailable;
  }
}
