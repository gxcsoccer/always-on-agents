import type { Env } from "../env";
import { registry, type FeishuApp } from "../registry";
import { compactLinkCode, linkCodes, parseLinkCommand, plainLinkReply } from "./flow-types";

/** Consumed before ingestion. Only original signed private text can prove consent. */
export async function receiveIdentityCommand(
  env: Env,
  app: FeishuApp,
  body: any,
  richText: (post: unknown) => string,
): Promise<boolean> {
  if (body.schema !== "2.0" || body.header?.event_type !== "im.message.receive_v1") return false;
  const message = body.event?.message,
    sender = body.event?.sender;
  if (!["text", "post"].includes(message?.message_type) || typeof message.content !== "string") return false;
  let text: unknown;
  try {
    const content = JSON.parse(message.content);
    text = message.message_type === "text" ? content.text : richText(content);
  } catch {
    return false;
  }
  if (typeof text !== "string") return false;
  const clean = text.replace(/@_user_\d+/g, " ").trim(),
    codes = linkCodes(clean),
    command = parseLinkCommand(clean);
  const direct =
    message.chat_type === "p2p" &&
    message.message_type === "text" &&
    !message.parent_id &&
    !message.root_id &&
    !message.thread_id;
  // A compact token is never a claim. Probe a whole DM only, so a real leaked code can be spent
  // while ordinary words and commit identifiers follow normal message ingestion.
  const compact = direct && compactLinkCode(text.trim());
  if (compact) codes.push(compact);
  const plain = direct && plainLinkReply(text);
  if (!command && !codes.length && !plain) return false;
  const subject = sender?.sender_id?.open_id,
    org = sender?.tenant_key;
  if (
    body.header.app_id !== app.app_id ||
    sender?.sender_type !== "user" ||
    !org ||
    org !== body.header.tenant_key ||
    typeof subject !== "string" ||
    !/^ou_[\w-]{1,100}$/.test(subject) ||
    typeof message.message_id !== "string" ||
    !/^[\w-]{1,100}$/.test(message.message_id) ||
    typeof message.chat_id !== "string" ||
    !/^[\w-]{1,100}$/.test(message.chat_id)
  )
    return !!command || codes.length > 0;
  const who = { app: app.app_id, org, subject },
    reg = registry(env);
  if (plain)
    return reg.personLinkPlain(
      app.tenant,
      who,
      message.message_id,
      message.chat_id,
      Number(message.create_time),
      plain,
    );
  if (
    direct &&
    command &&
    (!codes.length || (command.kind === "claim" && codes.length === 1 && clean.split(/\s+/).length <= 2))
  ) {
    await reg.personLinkChat(app.tenant, who, message.message_id, command, message.chat_id);
  } else if (codes.length || message.chat_type === "group") {
    const withheld = await reg.personLinkChat(
      app.tenant,
      who,
      message.message_id,
      { kind: "exposed", codes },
      message.chat_id,
    );
    return !!withheld || /^\/link(?:\s|$)/i.test(clean);
  }
  return true;
}
