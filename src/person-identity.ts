import type { Entry } from "./connectors/declarations";

/** The authenticated entry is always first. Only the other entry may extend read visibility. */
export type ViewerEntries = readonly [authenticated: Entry] | readonly [authenticated: Entry, linked: Entry];

/** Return the live counterpart in this tenant, or null. The storage owner checks the current link and membership. */
export type LookupViewerLink = (tenant: string, authenticated: Entry) => Promise<Entry | null>;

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
