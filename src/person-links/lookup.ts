import type { Entry } from "../connectors/declarations";
import type { Env } from "../env";
import type { LookupViewerLink } from "../person-identity";
import { registry } from "../registry";
import { LinkLookupUnavailable } from "./directory";
export { LinkLookupUnavailable } from "./directory";
import { linkingEnabled } from "./types";

export function viewerLinkLookup(env: Env): LookupViewerLink {
  return async (tenant, authenticated) => {
    if (!linkingEnabled(env, tenant)) return null;
    try {
      const result = await registry(env).viewerLinkResult(tenant, authenticated);
      if (result.failure) throw new LinkLookupUnavailable(result.failure);
      return result.link ?? null;
    } catch (failure) {
      if (failure instanceof LinkLookupUnavailable) throw failure;
      throw new LinkLookupUnavailable("temporary");
    }
  };
}

/** Reauthorize immediately before a linked stop or revocation. An unlinked or ineligible entry has no generation. */
export async function liveLinkGeneration(env: Env, tenant: string, authenticated: Entry): Promise<number | null> {
  return (await viewerLinkLookup(env)(tenant, authenticated))?.generation ?? null;
}
