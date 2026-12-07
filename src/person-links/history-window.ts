import type { Entry } from "../connectors/declarations";
import type { Env } from "../env";
import { scopeName, type Scope } from "../events";
import type { Item } from "../model/openai";
import { registry } from "../registry";
import { digest } from "../web/accounts";
import { MAX_HISTORY_TEXT } from "../brain/history";
import type { InboxRow } from "../brain/store";
import { entrySession, type SharedMessage } from "./history-source";

export function directHistoryEntry(scope: Scope, basis: InboxRow[]): Entry | undefined {
  if (scope.kind !== "user" || !basis.length) return;
  const first = basis[0],
    data = JSON.parse(first.data ?? "{}");
  const entry: Entry =
    first.source === "web"
      ? { issuer: "web", realm: scope.tenant, subject: scope.id }
      : {
          issuer: "feishu",
          realm: JSON.stringify([data.origin?.app_id, data.origin?.tenant_key]),
          subject: scope.id,
        };
  if (entry.issuer === "feishu" && (!data.origin?.app_id || !data.origin?.tenant_key)) return;
  const session = entrySession(entry);
  for (const row of basis) {
    const who = JSON.parse(row.principal),
      origin = JSON.parse(row.data ?? "{}");
    const target = JSON.parse(row.reply_to ?? "null");
    if (target?.connector !== entry.issuer) return;
    if (entry.issuer === "web" && target.address?.session !== session) return;
    if (
      entry.issuer === "feishu" &&
      (origin.origin?.app_id !== data.origin.app_id ||
        origin.origin?.tenant_key !== data.origin.tenant_key ||
        origin.chat_type !== "p2p" ||
        !origin.chat_id ||
        target.address?.chat_id !== origin.chat_id ||
        target.address?.app_id !== data.origin.app_id)
    )
      return;
    if (
      row.kind !== "message" ||
      row.session_key !== session ||
      row.source !== entry.issuer ||
      who.kind !== "human" ||
      who.id !== scope.id ||
      !who.explicit ||
      who.unlinked ||
      !origin.direct ||
      origin.group ||
      origin.card ||
      origin.question ||
      origin.routed_from ||
      origin.about_question ||
      origin.reply_only
    )
      return;
  }
  return entry;
}

/** Read only visible, delivered conversation. A link supplies no tool, approval, send target or persistent copy. */
export async function otherHistory(
  env: Env,
  tenant: string,
  entry: Entry,
  before: number,
  limit: number,
  localVersion: () => number,
) {
  const reg = registry(env);
  const link = await reg.privateHistoryLink(tenant, entry);
  if (!link?.key) return;
  const source = env.BRAIN.getByName(scopeName({ tenant, kind: "user", id: link.entry.subject }));
  const consent = await digest(link.key);
  const revision = localVersion();
  const page = await source.privateHistorySource(
    link.entry,
    { before: { at: before, id: "\uffff" } },
    limit,
    { consent, revision },
  );
  if (!page.messages.length) return;
  const expires = Math.min(...page.messages.map((item) => item.expires_at!));
  const current = async () =>
    Date.now() < expires &&
    (await reg.privateHistoryLink(tenant, entry))?.key === link.key &&
    (await source.sharedContentRevision()) === page.contentVersion &&
    localVersion() === revision;
  if (await current())
    return {
      messages: page.messages.reverse(),
      current,
      proof: { consent, revision: page.contentVersion },
      expires,
    };
}

export type NativeTurn = { at: number; current: boolean; items: Item[] };
/** Keep native tool calls together with their results and leave the triggering turn last. */
export function mergeModelWindow(
  native: NativeTurn[],
  remote: SharedMessage[],
  limit: number,
  maxBytes: number,
) {
  const active = native
    .slice()
    .reverse()
    .find((t) => t.current);
  if (!active) return [];
  const prior = native
    .filter((t) => !t.current)
    .concat(
      remote.map((m) => ({
        at: m.at,
        current: false,
        items: [
          {
            role: "user",
            content: JSON.stringify({
              private_history: {
                source: m.source,
                speaker: m.author,
                at: new Date(m.at).toISOString(),
                text: m.text.slice(0, MAX_HISTORY_TEXT),
              },
            }),
          },
        ],
      })),
    )
    .sort((a, b) => a.at - b.at);
  let used = active.items.length;
  if (used >= limit) {
    // An oversized current turn keeps its request plus the most recent complete call/result pairs.
    const user =
      active.items
        .slice()
        .reverse()
        .find((i) => i.role === "user") ?? active.items[0];
    const tail = active.items.slice(-(limit - 1)).filter((i) => i !== user);
    const calls = new Set(tail.filter((i) => i.type === "function_call").map((i) => i.call_id));
    return [user, ...tail.filter((i) => i.type !== "function_call_output" || calls.has(i.call_id))];
  }
  let start = prior.length;
  const encoder = new TextEncoder();
  const byteLength = (items: Item[]) => encoder.encode(JSON.stringify(items)).length;
  let bytes = byteLength(active.items);
  while (start && used + prior[start - 1].items.length <= limit) {
    const previous = prior[start - 1].items;
    bytes += byteLength(previous);
    if (bytes > maxBytes) break;
    used += previous.length;
    start--;
  }
  return prior
    .slice(start)
    .flatMap((t) => t.items)
    .concat(active.items);
}
