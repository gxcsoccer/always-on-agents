/**
 * A person's GitHub token, as it is kept for the few minutes of one visit to confirm a chat's link:
 * sealed for that visit alone, and given back to GitHub when the visit is over. Apart from anything
 * that knows people, chats or links, so that whatever keeps the visit can see to its end.
 */
import type { Env } from "../env";

const bytes = (text: string) => new TextEncoder().encode(text);

async function key(env: Env, visit: string): Promise<CryptoKey> {
  if (!env.GRANTS_KEY || env.GRANTS_KEY.length < 32) throw new Error("GRANTS_KEY is not set");
  const material = await crypto.subtle.importKey("raw", bytes(env.GRANTS_KEY), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: bytes("always-on-agents chat link visit"), info: bytes(visit) }, material, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

export async function sealForVisit(env: Env, visit: string, token: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: bytes(visit) }, await key(env, visit), bytes(token)));
  let binary = "";
  for (const byte of [...iv, ...sealed]) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export async function openForVisit(env: Env, visit: string, sealed: string): Promise<string> {
  const data = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
  return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.subarray(0, 12), additionalData: bytes(visit) }, await key(env, visit), data.subarray(12)));
}

/**
 * Gives a token back to GitHub, which is asked to make it no good: it was for one look. "done"
 * only where GitHub says so (its answer for done), or where the token is seen to be no good by
 * being tried (GitHub says of it what it says of any token that is not one): a token does not
 * always run out by itself, and any other answer leaves it not known. Otherwise a word for why,
 * with nothing of the token in it.
 */
export async function giveBack(env: Env, token: string): Promise<"done" | string> {
  const common = { accept: "application/vnd.github+json", "user-agent": "always-on-agent" };
  try {
    const answered = await fetch(`https://api.github.com/applications/${env.GITHUB_CLIENT_ID}/token`, {
      method: "DELETE",
      redirect: "manual",
      headers: { ...common, authorization: `Basic ${btoa(`${env.GITHUB_CLIENT_ID}:${env.GITHUB_CLIENT_SECRET}`)}`, "content-type": "application/json" },
      body: JSON.stringify({ access_token: token }),
      signal: AbortSignal.timeout(10_000),
    });
    if (answered.status === 204) return "done";
    const tried = await fetch("https://api.github.com/user", { redirect: "manual", headers: { ...common, authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    return tried.status === 401 ? "done" : `status_${answered.status}`;
  } catch {
    return "no_answer";
  }
}
