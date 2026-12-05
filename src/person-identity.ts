import type { Entry } from "./connectors/declarations";

/** Recheck the generation before acting through a linked entry. */
export type ViewerLink = { entry: Entry; generation: number };

/** The actor stays first. Its counterpart can expose owned records and authorize their stop or revocation. */
export type ViewerEntries = readonly [authenticated: Entry] | readonly [authenticated: Entry, linked: ViewerLink];

export type ViewerAttribution = { actor: Entry; on_behalf_of?: Entry };

/** Return the live counterpart in this tenant, or null. The storage owner checks the current link and membership. */
export type LookupViewerLink = (tenant: string, authenticated: Entry) => Promise<ViewerLink | null>;

const noViewerLink: LookupViewerLink = async () => null;

export async function resolveViewerEntries(
  tenant: string,
  authenticated: Entry,
  lookupViewerLink: LookupViewerLink = noViewerLink,
): Promise<ViewerEntries> {
  const linked = await lookupViewerLink(tenant, authenticated);
  return linked ? [authenticated, linked] : [authenticated];
}

/** Public response for GET /v1/web/agents/{agent}/identity. Never exposes entry identifiers. */
export type WebIdentityResponse =
  | { linked_entry_kinds: ["web"]; chat_identity_linked: false }
  | { linked_entry_kinds: ["web", "feishu"]; chat_identity_linked: true };
