/** State kept by the credential owner. Entries and claims are opaque, server-issued identifiers. */
export interface PublicAttempt {
  entry: string;
  brain: string;
  personName: string;
  chatName: string;
  digest?: string;
  active?: boolean;
  matched?: string;
  claim?: string;
}

export const publicAuthWords = {
  invalid: "这个验证码无效或已过期，请重新点卡片上的链接授权。",
  exhausted: "验证码错误次数太多，这次授权已作废。请重新向我发起请求。",
  success: "已授权，继续处理中。",
  cancelled: "已授权；这个请求已按你的要求取消。",
  revoked: "授权已被撤销，这个请求没有继续。需要的话请重新问我。",
  stopped: "授权已撤销，后续需要 GitHub 的步骤已停止。",
  other: "这个验证码只能由 @提问人 发出。",
  refused: "需要你先授权，但授权入口没能发给你。请稍后再问一次，或联系管理员。",
  outside: "需要你先授权，但你还不在这个助手的可用范围内，我没法把授权入口发给你。请联系管理员把你加入可用范围。",
};

export function publicAuthEnabled(env: { PUBLIC_AUTH_CARD?: string }): boolean {
  return env.PUBLIC_AUTH_CARD === "on";
}

type Pending = { nonce: string; expires_at: number; public?: PublicAttempt };
export function publicCodeStart(): number {
  const word = new Uint32Array(1);
  do {
    crypto.getRandomValues(word);
  } while (word[0] >= 4_294_000_000);
  return word[0] % 1_000_000;
}

/** Includes spent and replaced codes until their original deadlines. The caller serializes allocation. */
export async function unusedPublicCode(
  kept: Pending[],
  digest: (code: string) => Promise<string>,
  start = publicCodeStart(),
  retired: { digest: string; until: number }[] = [],
) {
  const used = new Set(kept.filter((item) => item.expires_at > Date.now()).map((item) => item.public?.digest));
  for (const code of retired) if (code.until > Date.now()) used.add(code.digest);
  for (let offset = 0; offset <= used.size && offset < 1_000_000; offset++) {
    const code = String((start + offset) % 1_000_000).padStart(6, "0");
    const hash = await digest(code);
    if (!used.has(hash)) return { code, hash };
  }
}

/** Only a unique, unexpired candidate for this card can be reserved. Retained duplicates fail closed. */
export function matchPublicCode(pending: Pending[], entry: string, hash: string, event: string, now: number) {
  const matches = pending.filter((p) => p.public?.digest === hash && p.expires_at > now);
  if (matches.length > 1) {
    for (const p of pending)
      if (p.public?.entry === entry && !p.public.claim) {
        p.public.active = false;
        delete p.public.matched;
      }
    return;
  }
  const found = matches[0];
  if (found?.public?.entry !== entry || !found.public.active || (found.public.matched && found.public.matched !== event)) return;
  found.public.matched = event;
  return found.nonce;
}

export function publicReturnCode(text: string, bot: string | undefined, mentions: { key?: string; id?: { open_id?: string } }[]): string | undefined {
  if (!bot || !mentions.length || mentions.some((m) => m.id?.open_id !== bot || !m.key || !text.includes(m.key))) return;
  const words = mentions.reduce((value, m) => value.replaceAll(m.key!, " "), text).trim();
  return /^[0-9]{6}$/.test(words) ? words : undefined;
}
