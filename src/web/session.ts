import type { Env } from "../env";

export const SESSION_COOKIE = "__Host-aoa-session";
export const WEB_TOKEN = /^[a-f0-9]{64}$/;

/** Absence permits server credentials on the server API. A malformed cookie never does. */
export function webCookie(request: Request, name: string): string | undefined {
  const pair = request.headers.get("Cookie")?.split(";").map(p => p.trim()).find(p => p.startsWith(name + "="));
  if (!pair) return undefined;
  const value = pair.slice(name.length + 1);
  return WEB_TOKEN.test(value) ? value : "";
}

export function webOriginConfigured(request: Request, env: Env): boolean {
  return !!env.WEB_GOOGLE_CLIENT_ID && new URL(request.url).origin === env.PUBLIC_ORIGIN?.replace(/\/$/, "");
}

export function validWebMutation(request: Request): boolean {
  return request.headers.get("Origin") === new URL(request.url).origin &&
    request.headers.get("X-AOA-Web") === "1" &&
    request.headers.get("Content-Type")?.split(";")[0] === "application/json";
}
