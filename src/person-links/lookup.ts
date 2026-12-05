import type { Entry } from "../connectors/declarations";
import type { Env } from "../env";
import type { LookupViewerLink } from "../person-identity";
import { registry } from "../registry";
import { linkingEnabled } from "./types";

export function viewerLinkLookup(env: Env): LookupViewerLink {
  return async (tenant, authenticated) => {
    if (!linkingEnabled(env, tenant)) return null;
    return registry(env).lookupViewerLink(tenant, authenticated);
  };
}

/** Reauthorize immediately before a linked stop or revocation. An unlinked or ineligible entry has no generation. */
export async function liveLinkGeneration(env: Env, tenant: string, authenticated: Entry): Promise<number | null> {
  return (await viewerLinkLookup(env)(tenant, authenticated))?.generation ?? null;
}
