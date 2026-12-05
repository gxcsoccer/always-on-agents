/** Produces the same encrypted envelope for connector tests and simulated inbound conversations. */
export async function chatWebhookRequest(
  appId: string,
  secret: string,
  payload: unknown,
  options: { sign?: boolean; age?: number } = {},
): Promise<Request> {
  const encoder = new TextEncoder();
  const digest = (value: string) => crypto.subtle.digest("SHA-256", encoder.encode(value));
  const key = await crypto.subtle.importKey("raw", await digest(secret), "AES-CBC", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-CBC", iv }, key, encoder.encode(JSON.stringify(payload)));
  const body = JSON.stringify({ encrypt: btoa(String.fromCharCode(...iv, ...new Uint8Array(encrypted))) });
  const headers = new Headers({ "content-type": "application/json" });
  if (options.sign !== false) {
    const ts = String(Math.floor(Date.now() / 1000) - (options.age ?? 0));
    const nonce = crypto.randomUUID();
    const bytes = new Uint8Array(await digest(ts + nonce + secret + body));
    headers.set("x-lark-request-timestamp", ts);
    headers.set("x-lark-request-nonce", nonce);
    headers.set("x-lark-signature", Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(""));
  }
  return new Request("https://agent.test/v1/feishu/events/" + appId, { method: "POST", body, headers });
}
