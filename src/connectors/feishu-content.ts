// Feishu may enrich a message after delivery. Compare what the sender supplied in the event
// and in messages.get, including link destinations, attachments and the identities mentioned.
import type { FeishuApp } from "../registry";
import { hex } from "./feishu-api";

export async function contentDigest(app: FeishuApp, type: string, raw: unknown, mentions: any[] = []): Promise<string | undefined> {
  if (typeof raw !== "string" || !Array.isArray(mentions)) return undefined;
  const ids = new Map<string, string>();
  for (const mention of mentions) {
    const id = typeof mention?.id === "string" ? mention.id : mention?.id?.open_id;
    if (typeof id !== "string" || !id || typeof mention?.key !== "string" || !/^@_user_\d+$/.test(mention.key) || ids.has(mention.key)) return undefined;
    // A fetch identifies our bot by its app id, an event by its open id.
    ids.set(mention.key, id === app.bot_open_id ? app.app_id : id);
  }

  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return undefined;
  }
  let value: unknown;
  if (type === "text" && typeof body?.text === "string") {
    // Keep typed text and actual mentions distinct even if their displayed words coincide.
    const parts: string[] = body.text.split(/(@_user_\d+)/g);
    if (parts.some((part, i) => i % 2 === 1 && !ids.has(part))) return undefined;
    value = parts.map((part, i) => i % 2 === 1 ? [ids.get(part)] : part);
  } else if (type === "post") {
    const locales = Object.values(body ?? {});
    const post = Array.isArray(body?.content) ? body : locales.length === 1 ? locales[0] as typeof body : undefined;
    if (!Array.isArray(post?.content) || !post.content.every(Array.isArray)) return undefined;
    for (const line of post.content) {
      for (const node of line) {
        if (!node || typeof node.tag !== "string") return undefined;
        if (node.tag === "at" && (typeof node.user_id !== "string" || !node.user_id || (node.user_id.startsWith("@_user_") && !ids.has(node.user_id)))) return undefined;
      }
    }
    value = [post.title ?? "", post.content.map((line: any[]) => line.map((node) => {
      if (node?.tag !== "at") return node;
      const { user_name: _display, user_id, ...fields } = node;
      return { ...fields, user_id: ids.get(user_id) ?? (user_id === app.bot_open_id ? app.app_id : user_id) };
    }))];
  } else if (type === "image" && typeof body?.image_key === "string" && body.image_key) {
    value = body.image_key;
  } else {
    return undefined;
  }

  // JSON member order and an omitted empty style do not change the rich text. Array order does.
  return hex(JSON.stringify([type, value, [...new Set(ids.values())].sort()], (key, part) => {
    if (key === "style" && Array.isArray(part) && part.length === 0) return undefined;
    if (part && typeof part === "object" && !Array.isArray(part)) return Object.fromEntries(Object.keys(part).sort().map((name) => [name, part[name]]));
    return part;
  }));
}
