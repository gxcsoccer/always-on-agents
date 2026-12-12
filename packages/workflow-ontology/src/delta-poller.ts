/**
 * RFC §3.1 Three-Source Trigger Abstraction: Read-Only MCP Delta Poller Engine.
 *
 * Converts stateless read-only MCP tool snapshots (e.g. Linear issues, Sentry alerts,
 * Notion database rows, PagerDuty incidents) into deduplicated delta events with bounded
 * watermark state and strictly non-PII `RoutingFact` structural attributes that feed
 * straight into 0-Token `evaluateRoutingFilters`.
 */

import type { RoutingFact } from "./types";

export interface DeltaWatermark {
  cursor?: string | null;
  /** Ordered list of recently observed item fingerprints (`<id>@<version>` or `<id>`), bounded by `maxSeenIds`. */
  seenIds: string[];
  /** Timestamp (ms) of the last successful poll; 0 / undefined indicates cold start. */
  lastPolledAt: number;
}

export interface DeltaPollItem {
  id: string;
  /** Optional revision/updatedAt fingerprint so updates to an existing item emit an "updated" delta. */
  version?: string;
  /** Strictly structural, non-PII routing hints for 0-Token filtering. */
  routing?: RoutingFact;
  /** Optional opaque provider URL/ref (never raw body or PII). */
  ref?: string;
}

export interface DeltaEvent {
  eventKey: string;
  itemId: string;
  change: "created" | "updated";
  version?: string;
  ref?: string;
  routing: RoutingFact;
}

export interface DeltaPollInput {
  pollId: string;
  items: DeltaPollItem[];
  nextCursor?: string | null;
  watermark?: DeltaWatermark | null;
  now: number;
  /** If false (default), the very first poll seeds baseline watermarks without emitting an initial storm. */
  emitInitial?: boolean;
  /** Maximum seen fingerprints retained in the ring buffer (default: 500). */
  maxSeenIds?: number;
}

export interface DeltaPollOutput {
  baselineSeeded: boolean;
  events: DeltaEvent[];
  skippedDuplicates: number;
  nextWatermark: DeltaWatermark;
}

const VALID_ROUTING_KEYS = new Set(["draft", "baseRef", "action", "conclusion"]);

function sanitizeRouting(raw: RoutingFact | undefined, change: "created" | "updated"): RoutingFact {
  const out: RoutingFact = {};
  if (raw) {
    if (typeof raw.draft === "boolean") out.draft = raw.draft;
    if (typeof raw.baseRef === "string" && raw.baseRef.trim()) out.baseRef = raw.baseRef.trim().slice(0, 120);
    if (typeof raw.action === "string" && raw.action.trim()) out.action = raw.action.trim().slice(0, 64);
    if (typeof raw.conclusion === "string" && raw.conclusion.trim()) out.conclusion = raw.conclusion.trim().slice(0, 64);
  }
  if (!out.action) out.action = change === "created" ? "opened" : "updated";
  // Defensive strip in case extra properties were cast in
  for (const key of Object.keys(out)) {
    if (!VALID_ROUTING_KEYS.has(key)) delete (out as Record<string, unknown>)[key];
  }
  return out;
}

function fingerprintOf(item: DeltaPollItem): string {
  return item.version ? `${item.id}@${item.version}` : item.id;
}

/**
 * Computes deduplicated delta events from a read-only MCP poll snapshot and advances the watermark.
 */
export function computeDeltaEvents(input: DeltaPollInput): DeltaPollOutput {
  const maxSeen = Math.max(10, Math.min(5000, input.maxSeenIds ?? 500));
  const prior = input.watermark;
  const isColdStart = !prior || prior.lastPolledAt <= 0;

  const seenOrder = [...(prior?.seenIds ?? [])];
  const seenSet = new Set(seenOrder);
  const seenItemIds = new Set(seenOrder.map((fp) => fp.split("@")[0]));

  const events: DeltaEvent[] = [];
  let skippedDuplicates = 0;

  for (const raw of input.items) {
    const id = String(raw.id ?? "").trim();
    if (!id) continue;
    const item: DeltaPollItem = {
      id,
      ...(raw.version !== undefined && String(raw.version).trim() ? { version: String(raw.version).trim() } : {}),
      ...(raw.ref ? { ref: String(raw.ref).trim().slice(0, 300) } : {}),
      ...(raw.routing ? { routing: raw.routing } : {}),
    };
    const fp = fingerprintOf(item);
    if (seenSet.has(fp)) {
      skippedDuplicates++;
      continue;
    }

    const change: "created" | "updated" = seenItemIds.has(id) ? "updated" : "created";
    seenSet.add(fp);
    seenItemIds.add(id);
    seenOrder.push(fp);

    if (!isColdStart || input.emitInitial === true) {
      events.push({
        eventKey: `mcp-delta:${input.pollId}:${fp}`,
        itemId: id,
        change,
        ...(item.version ? { version: item.version } : {}),
        ...(item.ref ? { ref: item.ref } : {}),
        routing: sanitizeRouting(item.routing, change),
      });
    }
  }

  // Keep only the most recent `maxSeen` fingerprints so SQLite rows stay strictly bounded.
  const boundedSeen = seenOrder.length > maxSeen ? seenOrder.slice(-maxSeen) : seenOrder;

  return {
    baselineSeeded: isColdStart && input.emitInitial !== true,
    events,
    skippedDuplicates,
    nextWatermark: {
      cursor: input.nextCursor !== undefined ? input.nextCursor : (prior?.cursor ?? null),
      seenIds: boundedSeen,
      lastPolledAt: input.now,
    },
  };
}
