import { afterEach, expect, it, vi } from "vitest";
import { IdentityTokenKeys } from "../src/person-links/oauth-keys";

const key = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const config = (keys: Record<string, string>, active = Object.keys(keys)[0]) => ({ PERSON_LINK_TOKEN_KEYS: JSON.stringify({ active, keys }) });
const binding = { tenant: "t", web: "w", generation: 1, purpose: "access" } as const;

afterEach(() => vi.restoreAllMocks());

it("imports the keys once for the same configuration and afresh for any other", async () => {
  const imports = vi.spyOn(crypto.subtle, "importKey");
  const first = config({ a: key(), b: key() });
  const one = await IdentityTokenKeys.load(first);
  const again = await IdentityTokenKeys.load({ ...first });
  expect(again).toBe(one);
  expect(imports).toHaveBeenCalledTimes(2);

  // Rotating the active key is a different configuration: nothing from the old one is reused.
  const rotated = config(JSON.parse(first.PERSON_LINK_TOKEN_KEYS).keys, "b");
  const next = await IdentityTokenKeys.load(rotated);
  expect(next).not.toBe(one);
  expect(next.active).toBe("b");
  expect(imports).toHaveBeenCalledTimes(4);
  // Tokens sealed under the earlier configuration still open with the same key material.
  expect(await next.decrypt(await one.encrypt("secret", binding), binding)).toBe("secret");
});

it("does not keep a failed configuration, and a broken one never reuses the last good keys", async () => {
  const good = config({ a: key() });
  await IdentityTokenKeys.load(good);
  await expect(IdentityTokenKeys.load({ PERSON_LINK_TOKEN_KEYS: "{" })).rejects.toThrow("identity credential key unavailable");
  await expect(IdentityTokenKeys.load({ PERSON_LINK_TOKEN_KEYS: undefined } as never)).rejects.toThrow();
  const imports = vi.spyOn(crypto.subtle, "importKey");
  await IdentityTokenKeys.load(good);
  expect(imports).toHaveBeenCalledTimes(1);
});
