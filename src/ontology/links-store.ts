/**
 * Registry DO persistence & deterministic L1 guard for cross-scope operational OntologyLinks.
 *
 * Lives in the multi-tenant Registry DO alongside `person_links` (`src/person-links/store.ts`)
 * because operational links (repo <-> group, owner <-> repo) span multiple scopes within a tenant.
 *
 * Security invariants enforced deterministically (0 tokens, fail-closed):
 *  1. `same_person` is HARD-REJECTED here: personal identity links come exclusively from `person_links`.
 *  2. Every link requires >=1 evidence item from a `trusted_internal` source; `untrusted_external`-only
 *     evidence (e.g. public GitHub issues or external chats) is always rejected.
 *  3. If a `rawSourceByCallId` map is provided, every evidence quote is checked for grounding.
 */

import {
  OPERATIONAL_RELATIONS,
  type LinkStatus,
  type OnlineFeedbackEvent,
  type OnlineHealthMetrics,
  type OntologyLink,
  type OperationalRelation,
  type ProposedLinkInput,
} from "./types";

const ALLOWED_RELATIONS = new Set<string>(OPERATIONAL_RELATIONS);

export interface LinkValidationResult {
  accepted: boolean;
  link?: OntologyLink;
  errors: string[];
}

export function linkIdFor(from: string, relation: OperationalRelation, to: string, scopeNote?: string): string {
  return `${from}|${relation}|${to}${scopeNote ? `|${scopeNote}` : ""}`;
}

export function validateProposedLink(
  input: ProposedLinkInput,
  now: number,
  rawSourceByCallId?: ReadonlyMap<string, string>,
): LinkValidationResult {
  const errors: string[] = [];

  if (input.relation === "same_person") {
    errors.push("IDENTITY_LINK_FORBIDDEN: same_person must come exclusively from verified person_links (OAuth/DM challenge), never from inference");
  } else if (!ALLOWED_RELATIONS.has(input.relation)) {
    errors.push(`INVALID_RELATION: "${input.relation}" is not one of the 6 allowed operational relations`);
  }

  if (!input.from || !input.to || input.from === input.to) {
    errors.push("INVALID_ENDPOINTS: from and to must be distinct non-empty canonical object IDs");
  }

  const conf = Number(input.confidence);
  if (!Number.isFinite(conf) || conf < 0 || conf > 1) {
    errors.push(`INVALID_CONFIDENCE: confidence must be between 0 and 1`);
  }

  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    errors.push("MISSING_EVIDENCE: every operational link requires at least one grounded evidence item");
  } else {
    let hasTrusted = false;
    for (const ev of input.evidence) {
      if (!ev.toolCallId?.trim() || !ev.toolName?.trim() || !ev.quote?.trim()) {
        errors.push("INCOMPLETE_EVIDENCE: evidence requires toolCallId, toolName and quote");
        continue;
      }
      if (rawSourceByCallId) {
        const raw = rawSourceByCallId.get(ev.toolCallId);
        if (raw === undefined) {
          errors.push(`UNKNOWN_TOOL_CALL_ID: "${ev.toolCallId}" was not executed in this discovery run`);
          continue;
        }
        const normRaw = raw.toLowerCase().replace(/\s+/g, " ");
        const normQuote = ev.quote.toLowerCase().replace(/\s+/g, " ").trim();
        if (normQuote.length < 3 || !normRaw.includes(normQuote)) {
          errors.push(`UNGROUNDED_QUOTE: quote "${ev.quote.slice(0, 60)}" not found in output of ${ev.toolCallId}`);
          continue;
        }
      }
      if (ev.trustLevel === "trusted_internal") hasTrusted = true;
    }
    if (!hasTrusted && errors.length === 0) {
      errors.push("UNTRUSTED_EVIDENCE_ONLY: untrusted_external sources (e.g. public issues) cannot establish operational links on their own");
    }
  }

  if (errors.length > 0) return { accepted: false, errors };

  const relation = input.relation as OperationalRelation;
  const scopeNote = input.scopeNote?.trim() || undefined;
  return {
    accepted: true,
    errors: [],
    link: {
      id: linkIdFor(input.from, relation, input.to, scopeNote),
      from: input.from,
      relation,
      to: input.to,
      ...(scopeNote ? { scopeNote } : {}),
      confidence: Math.round(conf * 100) / 100,
      status: "proposed",
      evidence: input.evidence.map((e) => ({
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        trustLevel: e.trustLevel,
        quote: e.quote.slice(0, 240),
      })),
      discoveredBy: input.discoveredBy,
      lastVerifiedAt: now,
      contradictionCount: 0,
    },
  };
}

type LinkRow = {
  id: string;
  from_ref: string;
  relation: string;
  to_ref: string;
  scope_note: string | null;
  confidence: number;
  status: string;
  evidence_json: string;
  discovered_by: string;
  last_verified_at: number;
  contradiction_count: number;
};

function rowToLink(r: LinkRow): OntologyLink {
  return {
    id: r.id,
    from: r.from_ref,
    relation: r.relation as OperationalRelation,
    to: r.to_ref,
    ...(r.scope_note ? { scopeNote: r.scope_note } : {}),
    confidence: r.confidence,
    status: r.status as LinkStatus,
    evidence: JSON.parse(r.evidence_json),
    discoveredBy: r.discovered_by as OntologyLink["discoveredBy"],
    lastVerifiedAt: r.last_verified_at,
    contradictionCount: r.contradiction_count,
  };
}

export class OntologyLinksStore {
  constructor(private sql: SqlStorage) {
    sql.exec(`
      CREATE TABLE IF NOT EXISTS ontology_links (
        tenant TEXT NOT NULL,
        id TEXT NOT NULL,
        from_ref TEXT NOT NULL,
        relation TEXT NOT NULL,
        to_ref TEXT NOT NULL,
        scope_note TEXT,
        confidence REAL NOT NULL,
        status TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        discovered_by TEXT NOT NULL,
        last_verified_at INTEGER NOT NULL,
        contradiction_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (tenant, id)
      );
      CREATE INDEX IF NOT EXISTS ontology_links_lookup ON ontology_links(tenant, relation, to_ref, status);
      CREATE TABLE IF NOT EXISTS ontology_link_feedback (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tenant TEXT NOT NULL,
        link_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        actor TEXT NOT NULL,
        override_to TEXT,
        note TEXT,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ontology_link_feedback_tenant ON ontology_link_feedback(tenant, link_id, at);
    `);
  }

  upsertProposed(
    tenant: string,
    inputs: ProposedLinkInput[],
    now: number,
    rawSourceByCallId?: ReadonlyMap<string, string>,
  ): { accepted: OntologyLink[]; rejected: { input: ProposedLinkInput; errors: string[] }[] } {
    const accepted: OntologyLink[] = [];
    const rejected: { input: ProposedLinkInput; errors: string[] }[] = [];

    for (const input of inputs) {
      const check = validateProposedLink(input, now, rawSourceByCallId);
      if (!check.accepted || !check.link) {
        rejected.push({ input, errors: check.errors });
        continue;
      }
      const l = check.link;
      const existing = this.sql
        .exec<{ status: string; contradiction_count: number }>(
          "SELECT status, contradiction_count FROM ontology_links WHERE tenant=? AND id=?",
          tenant,
          l.id,
        )
        .toArray()[0];

      // Preserve already-verified status unless it had gone stale; refreshing a stale link resets it to proposed.
      const nextStatus: LinkStatus = existing?.status === "verified" ? "verified" : "proposed";
      const nextContradictions = existing?.status === "stale" ? 0 : (existing?.contradiction_count ?? 0);

      this.sql.exec(
        `INSERT INTO ontology_links
          (tenant, id, from_ref, relation, to_ref, scope_note, confidence, status, evidence_json, discovered_by, last_verified_at, contradiction_count)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(tenant, id) DO UPDATE SET
          confidence=excluded.confidence,
          status=excluded.status,
          evidence_json=excluded.evidence_json,
          discovered_by=excluded.discovered_by,
          last_verified_at=excluded.last_verified_at,
          contradiction_count=excluded.contradiction_count`,
        tenant,
        l.id,
        l.from,
        l.relation,
        l.to,
        l.scopeNote ?? null,
        l.confidence,
        nextStatus,
        JSON.stringify(l.evidence),
        l.discoveredBy,
        now,
        nextContradictions,
      );
      accepted.push({ ...l, status: nextStatus, contradictionCount: nextContradictions });
    }

    return { accepted, rejected };
  }

  list(
    tenant: string,
    filter?: { relation?: OperationalRelation; to?: string; from?: string; statuses?: LinkStatus[] },
  ): OntologyLink[] {
    const clauses = ["tenant=?"];
    const params: unknown[] = [tenant];
    if (filter?.relation) {
      clauses.push("relation=?");
      params.push(filter.relation);
    }
    if (filter?.to) {
      clauses.push("to_ref=?");
      params.push(filter.to);
    }
    if (filter?.from) {
      clauses.push("from_ref=?");
      params.push(filter.from);
    }
    if (filter?.statuses?.length) {
      clauses.push(`status IN (${filter.statuses.map(() => "?").join(",")})`);
      params.push(...filter.statuses);
    }
    return this.sql
      .exec<LinkRow>(
        `SELECT id, from_ref, relation, to_ref, scope_note, confidence, status, evidence_json, discovered_by, last_verified_at, contradiction_count
         FROM ontology_links WHERE ${clauses.join(" AND ")} ORDER BY confidence DESC, last_verified_at DESC LIMIT 64`,
        ...params,
      )
      .toArray()
      .map(rowToLink);
  }

  recordFeedback(tenant: string, events: OnlineFeedbackEvent[]): OnlineHealthMetrics {
    const staleTriggered = new Set<string>();
    for (const ev of events) {
      this.sql.exec(
        "INSERT INTO ontology_link_feedback (tenant, link_id, kind, actor, override_to, note, at) VALUES (?,?,?,?,?,?,?)",
        tenant,
        ev.linkId,
        ev.kind,
        ev.actor,
        ev.overrideTo ?? null,
        ev.note ?? null,
        ev.at,
      );
      const row = this.sql
        .exec<{ status: string; contradiction_count: number }>(
          "SELECT status, contradiction_count FROM ontology_links WHERE tenant=? AND id=?",
          tenant,
          ev.linkId,
        )
        .toArray()[0];
      if (!row) continue;

      if (ev.kind === "accepted_as_is") {
        this.sql.exec(
          "UPDATE ontology_links SET status='verified', last_verified_at=?, contradiction_count=0 WHERE tenant=? AND id=?",
          ev.at,
          tenant,
          ev.linkId,
        );
      } else {
        const nextCount = row.contradiction_count + 1;
        const markStale = ev.kind === "delivery_or_assign_failed" || nextCount >= 2;
        const nextStatus = markStale ? "stale" : row.status;
        this.sql.exec(
          "UPDATE ontology_links SET status=?, contradiction_count=? WHERE tenant=? AND id=?",
          nextStatus,
          nextCount,
          tenant,
          ev.linkId,
        );
        if (markStale) staleTriggered.add(ev.linkId);
      }
    }

    const counts = this.sql
      .exec<{ kind: string; n: number }>(
        "SELECT kind, count(*) AS n FROM ontology_link_feedback WHERE tenant=? GROUP BY kind",
        tenant,
      )
      .toArray();
    let acceptedAsIsCount = 0;
    let overrideOrFailureCount = 0;
    for (const c of counts) {
      if (c.kind === "accepted_as_is") acceptedAsIsCount += c.n;
      else overrideOrFailureCount += c.n;
    }
    const totalObservations = acceptedAsIsCount + overrideOrFailureCount;
    return {
      totalObservations,
      acceptedAsIsCount,
      overrideOrFailureCount,
      onlineAcceptRate: totalObservations > 0 ? acceptedAsIsCount / totalObservations : 1,
      staleLinksTriggered: [...staleTriggered],
    };
  }
}
