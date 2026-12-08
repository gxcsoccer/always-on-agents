import type { Env } from "../env";
import { open, seal } from "../oauth-crypto";

export type TokenBinding = {
  tenant: string;
  web: string;
  generation: number | string;
  purpose: "access" | "refresh";
};
export type SealedToken = { kid: string; value: string };
const invalid = () => new Error("identity credential key unavailable");
const keyId = /^[A-Za-z0-9_-]{1,32}$/;
let loaded: { digest: string; keys: Promise<IdentityTokenKeys> } | undefined;

/** No secret or provider data is included in errors. Callers outside identity linking receive only link status. */
export class IdentityTokenKeys {
  private constructor(
    readonly active: string,
    private keys: Map<string, CryptoKey>,
  ) {}

  /**
   * Imported keys are reused for the identical configuration only: the cache is keyed by a digest of the whole
   * configuration string, so any rotation or edit imports afresh. Failures are not kept.
   */
  static async load(env: Pick<Env, "PERSON_LINK_TOKEN_KEYS">) {
    const config = env.PERSON_LINK_TOKEN_KEYS ?? "";
    const digest = Array.from(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(config))),
      (b) => b.toString(16).padStart(2, "0"),
    ).join("");
    if (loaded?.digest !== digest) {
      const keys = IdentityTokenKeys.importConfig(config);
      loaded = { digest, keys };
      keys.catch(() => {
        if (loaded?.keys === keys) loaded = undefined;
      });
    }
    return loaded.keys;
  }

  private static async importConfig(config: string) {
    const env = { PERSON_LINK_TOKEN_KEYS: config };
    try {
      const { active, keys } = JSON.parse(env.PERSON_LINK_TOKEN_KEYS ?? "");
      if (
        typeof active !== "string" ||
        !keyId.test(active) ||
        !keys ||
        typeof keys !== "object" ||
        Array.isArray(keys)
      )
        throw invalid();
      const imported = new Map<string, CryptoKey>();
      for (const [id, encoded] of Object.entries(keys)) {
        if (!keyId.test(id) || typeof encoded !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(encoded))
          throw invalid();
        const raw = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
        imported.set(
          id,
          await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]),
        );
      }
      if (!imported.has(active)) throw invalid();
      return new IdentityTokenKeys(active, imported);
    } catch {
      throw invalid();
    }
  }

  has(kid: string) {
    return this.keys.has(kid);
  }

  private context(kid: string, binding: TokenBinding) {
    return JSON.stringify([
      "person-link",
      kid,
      binding.tenant,
      binding.web,
      binding.generation,
      binding.purpose,
    ]);
  }

  async encrypt(text: string, binding: TokenBinding): Promise<SealedToken> {
    return {
      kid: this.active,
      value: await seal(this.keys.get(this.active)!, text, this.context(this.active, binding)),
    };
  }

  async decrypt(token: SealedToken, binding: TokenBinding): Promise<string> {
    const key = this.keys.get(token.kid);
    if (!key) throw invalid();
    try {
      return await open(key, token.value, this.context(token.kid, binding));
    } catch {
      throw invalid();
    }
  }
}
