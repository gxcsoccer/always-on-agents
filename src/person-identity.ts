import type { Entry } from "./connectors/declarations";
import { sameEntry } from "./run-panel";

/** Recheck the generation before acting through a linked entry. */
export type ViewerLink = { entry: Entry; generation: number };

/** Stage A admits reads of one's own records, revoking one's own grant, stopping one's own workflow,
 * and stopping one's own turn. A linked entry cannot issue or increase authority.
 * Private chat turns also require their source audience policy. */
export type ViewerEntries = readonly [authenticated: Entry] | readonly [authenticated: Entry, linked: ViewerLink];

export type ViewerIdentity = { entry: Entry | null; linked?: ViewerLink };
export type ViewerAttribution = { actor: Entry; on_behalf_of?: Entry };

/** The caller checks the link generation and source policy at the time of the action. */
export function ownedBy(viewer: ViewerIdentity, owner: Entry | null): boolean {
  return viewer.entry !== null && (sameEntry(viewer.entry, owner) || sameEntry(viewer.linked?.entry ?? null, owner));
}

/** Attribution for an owned record. Authorization through admin standing is a separate decision. */
export function actingFor(viewer: ViewerIdentity, owner: Entry): ViewerAttribution {
  if (!viewer.entry || !ownedBy(viewer, owner)) throw new Error("viewer does not own this record");
  return sameEntry(viewer.entry, owner) ? { actor: viewer.entry } : { actor: viewer.entry, on_behalf_of: owner };
}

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

/** Chat identity issuers supported by the link registry. */
export const chatIssuers = ["feishu"] as const;
export type ChatIssuer = (typeof chatIssuers)[number];

/** Personal, ID-free response for GET /v1/web/agents/{agent}/identity. Pending expiry is Unix milliseconds. */
/**
 * `oauth: "not_configured"` appears while someone would have to start linking and this deployment cannot complete
 * a provider sign-in yet (server configuration). It says nothing about which part is missing.
 */
export type WebIdentityResponse = { linking: "unavailable" | "available"; oauth?: "not_configured" } & (
  | { link: { state: "none" }; linked_entry_kinds: [] }
  | { link: { state: "temporarily_unconfirmed"; display_name?: string | null; linked_at?: number | null }; linked_entry_kinds: [] }
  | { link: { state: "suspended"; reason: "reconnect_required" }; linked_entry_kinds: [] }
  | { link: { state: "pending"; expires_at: number }; linked_entry_kinds: [] }
  | { link: { state: "linked"; display_name: string; linked_at: number }; linked_entry_kinds: [ChatIssuer] }
);
