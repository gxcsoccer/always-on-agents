import { TOKEN_V2, TOKEN_V3, API } from "../connectors/feishu-api";

export const identityAuthorize = "https://accounts.feishu.cn/open-apis/authen/v1/authorize";
/** oauth_v2 is the per-app token endpoint switch shared with document authorisation. */
type App = { app_id: string; app_secret: string; oauth_v2?: number | null };
export type RenewableIdentity = {
  openId: string;
  org: string;
  name: string;
  avatar: string | null;
  secondName: string | null;
  refresh: string;
  issued: number;
  expires: number;
};
type Rotation = {refresh:string; issued:number; expires:number|null};

export function renewalDue(issued: number, expires: number) {
  return issued + Math.min(86_400_000, Math.floor((expires - issued) / 2));
}

export class ProviderFailure extends Error {
  constructor(readonly reason: "invalid" | "uncertain") {
    super("identity provider " + reason);
  }
}
function safeId(s: unknown): s is string {
  return typeof s === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(s);
}

/** The access token lives only for this user-info call. No caller receives a document-capable access token. */
export async function identify(
  app: App,
  grant: { code: string; verifier: string; redirect: string } | { refresh: string },
  saveRotation?: (rotation: Rotation) => Promise<void>,
): Promise<RenewableIdentity> {
  const data =
    "code" in grant
      ? {
          grant_type: "authorization_code",
          code: grant.code,
          code_verifier: grant.verifier,
          redirect_uri: grant.redirect,
        }
      : { grant_type: "refresh_token", refresh_token: grant.refresh };
  const issued = Date.now();
  let token, response;
  try {
    // Some apps fail PKCE on the current endpoint (20049); the operator switches those to the older one.
    response = await fetch(app.oauth_v2 ? TOKEN_V2 : TOKEN_V3, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ...data,
        client_id: app.app_id,
        client_secret: app.app_secret,
        scope: "offline_access",
      }),
    });
    token = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new ProviderFailure("uncertain");
  }
  // A failed exchange revokes the link only when Feishu identifies an unusable user grant.
  if (response.status === 400 &&
      typeof token?.code === "number" && [20008, 20010, 20026, 20037, 20064, 20066, 20073].includes(token.code))
    throw new ProviderFailure("invalid");
  if (!response.ok || token?.code !== 0 || typeof token.refresh_token !== "string" || !token.refresh_token)
    throw new ProviderFailure("uncertain");
  const lifetime = token.refresh_token_expires_in;
  const expires = typeof lifetime === "number" && Number.isSafeInteger(lifetime) && lifetime > 0 &&
    Number.isSafeInteger(issued + lifetime * 1000) ? issued + lifetime * 1000 : null;
  // A successful rotation consumes the old refresh token even if another response field is missing.
  await saveRotation?.({refresh: token.refresh_token, issued, expires});
  if (!expires || typeof token.scope !== "string" || !token.scope.split(/\s+/).includes("offline_access") ||
      typeof token.access_token !== "string" || !token.access_token)
    throw new ProviderFailure("uncertain");
  let info;
  try {
    const found = await fetch(API + "/authen/v1/user_info", {
      headers: { authorization: "Bearer " + token.access_token },
      redirect: "manual",
      signal: AbortSignal.timeout(8000),
    });
    info = (await found.json()) as {
      code?: number;
      data?: {
        open_id?: unknown;
        tenant_key?: unknown;
        name?: unknown;
        avatar_url?: unknown;
        en_name?: unknown;
        union_id?: unknown;
        user_id?: unknown;
      };
    };
    if (!found.ok || info?.code !== 0) throw new Error();
  } catch {
    throw new ProviderFailure("uncertain");
  }
  const who = info.data;
  if (!who || !safeId(who.open_id) || !safeId(who.tenant_key)) throw new ProviderFailure("uncertain");
  const label = (value: unknown) => {
    if (typeof value !== "string") return null;
    const clean = value.trim();
    if (
      !clean ||
      clean.length > 120 ||
      /[\u0000-\u001f\u007f]/.test(clean) ||
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean) ||
      /^(ou_|on_|oc_|cli_)/i.test(clean) ||
      [who.open_id, who.tenant_key, who.union_id, who.user_id, app.app_id].includes(clean)
    )
      return null;
    return clean;
  };
  let avatar: string | null = null;
  if (typeof who.avatar_url === "string" && who.avatar_url.length <= 2048) {
    try {
      const url = new URL(who.avatar_url);
      const official = ["feishu.cn", "feishucdn.com", "larksuitecdn.com"].some(
        (host) => url.hostname === host || url.hostname.endsWith("." + host),
      );
      if (official && url.protocol === "https:" && !url.port && !url.username && !url.password)
        avatar = url.href;
    } catch {
      /* Optional provider image. */
    }
  }
  return {
    openId: who.open_id,
    org: who.tenant_key,
    name: label(who.name) ?? "飞书账号",
    secondName: label(who.en_name),
    avatar,
    refresh: token.refresh_token,
    issued,
    expires,
  };
}
