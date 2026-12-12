/**
 * Runtime-agnostic in-memory Ontology Store with pluggable persistence hooks.
 *
 * Implements the exact same L1 validation and online drift self-healing rules as
 * `src/ontology/links-store.ts` (Cloudflare DO SQLite):
 *  - `same_person` hard reject
 *  - `>=1 trusted_internal` grounded evidence required
 *  - `contradictionCount >= 2` or `delivery_or_assign_failed` -> auto-marks `stale`
 */

import { validateOntologyObject, validateProposedLink } from "./guard";
import { projectAssetSource, projectWorkspaceSnapshot } from "./projector";
import type {
  AssetSourceInput,
  LinkStatus,
  OnlineFeedbackEvent,
  OnlineHealthMetrics,
  OntologyLink,
  OntologyObject,
  OntologyObjectInput,
  OntologySnapshot,
  OperationalRelation,
  ProbeSuggestion,
  ProjectedSource,
  ProposedLinkInput,
} from "./types";

export interface SerializedOntologyState {
  schemaVersion: 1;
  workspaceId: string;
  sources: AssetSourceInput[];
  objects: OntologyObject[];
  links: OntologyLink[];
  feedback: OnlineFeedbackEvent[];
}

export interface PersistenceAdapter {
  load(): SerializedOntologyState | undefined;
  save(state: SerializedOntologyState): void;
}

export class PortableOntologyStore {
  readonly workspaceId: string;
  private sources = new Map<string, AssetSourceInput>();
  private objects = new Map<string, OntologyObject>();
  private links = new Map<string, OntologyLink>();
  private feedback: OnlineFeedbackEvent[] = [];
  private persistence?: PersistenceAdapter;

  constructor(workspaceId = "default", persistence?: PersistenceAdapter) {
    this.workspaceId = workspaceId;
    this.persistence = persistence;
    const loaded = persistence?.load();
    if (loaded && loaded.schemaVersion === 1) {
      for (const s of loaded.sources ?? []) this.sources.set(s.id.trim().toLowerCase(), s);
      for (const o of loaded.objects ?? []) this.objects.set(o.id, o);
      for (const l of loaded.links ?? []) this.links.set(l.id, l);
      this.feedback = [...(loaded.feedback ?? [])];
    }
  }

  private flush(): void {
    if (!this.persistence) return;
    this.persistence.save(this.serialize());
  }

  serialize(): SerializedOntologyState {
    return {
      schemaVersion: 1,
      workspaceId: this.workspaceId,
      sources: [...this.sources.values()],
      objects: [...this.objects.values()],
      links: [...this.links.values()],
      feedback: [...this.feedback],
    };
  }

  registerSources(inputs: AssetSourceInput[]): {
    projected: ProjectedSource[];
    probePlan: ProbeSuggestion[];
  } {
    const projected: ProjectedSource[] = [];
    for (const raw of inputs) {
      const id = raw.id?.trim().toLowerCase();
      if (!id) continue;
      this.sources.set(id, { ...raw, id });
      projected.push(projectAssetSource({ ...raw, id }));
    }
    this.flush();
    // Build combined probe plan over all registered sources so the caller gets full workspace discovery steps.
    const allProjected = [...this.sources.values()].map(projectAssetSource);
    const probePlan = allProjected.flatMap((s) => {
      const out: ProbeSuggestion[] = [];
      for (const r of s.resources) {
        out.push({
          sourceId: s.id,
          kind: "resource",
          target: r.uri,
          requiredParams: [],
          reason: r.description?.trim() || `Read resource ${r.name ?? r.uri}`,
        });
      }
      for (const c of s.capabilities) {
        if (!c.probeCandidate) continue;
        out.push({
          sourceId: s.id,
          kind: "tool",
          target: c.key,
          requiredParams: c.requiredParams,
          reason: c.description || `Read-only discovery probe (${c.effectReason})`,
        });
      }
      return out;
    });
    probePlan.sort((a, b) => {
      if (a.requiredParams.length !== b.requiredParams.length) return a.requiredParams.length - b.requiredParams.length;
      if (a.kind !== b.kind) return a.kind === "resource" ? -1 : 1;
      return `${a.sourceId}:${a.target}`.localeCompare(`${b.sourceId}:${b.target}`);
    });
    return { projected, probePlan };
  }

  upsertObjects(
    inputs: OntologyObjectInput[],
    now = Date.now(),
    rawSourceByCallId?: ReadonlyMap<string, string>,
  ): { accepted: OntologyObject[]; rejected: { input: OntologyObjectInput; errors: string[] }[] } {
    const accepted: OntologyObject[] = [];
    const rejected: { input: OntologyObjectInput; errors: string[] }[] = [];

    for (const input of inputs) {
      const check = validateOntologyObject(input, now, rawSourceByCallId);
      if (!check.accepted || !check.object) {
        rejected.push({ input, errors: check.errors });
        continue;
      }
      this.objects.set(check.object.id, check.object);
      accepted.push(check.object);
    }

    if (accepted.length > 0) this.flush();
    return { accepted, rejected };
  }

  upsertProposedLinks(
    inputs: ProposedLinkInput[],
    now = Date.now(),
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
      const existing = this.links.get(check.link.id);
      const nextStatus: LinkStatus = existing?.status === "verified" ? "verified" : "proposed";
      const nextContradictions = existing?.status === "stale" ? 0 : (existing?.contradictionCount ?? 0);
      const stored: OntologyLink = {
        ...check.link,
        status: nextStatus,
        contradictionCount: nextContradictions,
        lastVerifiedAt: now,
      };
      this.links.set(stored.id, stored);
      accepted.push(stored);
    }

    if (accepted.length > 0) this.flush();
    return { accepted, rejected };
  }

  listLinks(filter?: {
    relation?: OperationalRelation;
    from?: string;
    to?: string;
    statuses?: LinkStatus[];
  }): OntologyLink[] {
    return [...this.links.values()]
      .filter((l) => {
        if (filter?.relation && l.relation !== filter.relation) return false;
        if (filter?.from && l.from !== filter.from) return false;
        if (filter?.to && l.to !== filter.to) return false;
        if (filter?.statuses?.length && !filter.statuses.includes(l.status)) return false;
        return true;
      })
      .sort((a, b) => b.confidence - a.confidence || b.lastVerifiedAt - a.lastVerifiedAt);
  }

  listObjects(filter?: { source?: string; objectType?: string }): OntologyObject[] {
    return [...this.objects.values()]
      .filter((o) => {
        if (filter?.source && o.ref.source !== filter.source.toLowerCase()) return false;
        if (filter?.objectType && o.objectType !== filter.objectType.toLowerCase()) return false;
        return true;
      })
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  recordFeedback(events: OnlineFeedbackEvent[]): OnlineHealthMetrics {
    const staleTriggered = new Set<string>();
    for (const ev of events) {
      this.feedback.push(ev);
      const existing = this.links.get(ev.linkId);
      if (!existing) continue;

      if (ev.kind === "accepted_as_is") {
        this.links.set(ev.linkId, {
          ...existing,
          status: "verified",
          lastVerifiedAt: ev.at,
          contradictionCount: 0,
        });
      } else {
        const nextCount = existing.contradictionCount + 1;
        const markStale = ev.kind === "delivery_or_assign_failed" || nextCount >= 2;
        this.links.set(ev.linkId, {
          ...existing,
          status: markStale ? "stale" : existing.status,
          contradictionCount: nextCount,
        });
        if (markStale) staleTriggered.add(ev.linkId);
      }
    }

    if (events.length > 0) this.flush();

    let acceptedAsIsCount = 0;
    let overrideOrFailureCount = 0;
    for (const ev of this.feedback) {
      if (ev.kind === "accepted_as_is") acceptedAsIsCount++;
      else overrideOrFailureCount++;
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

  async snapshot(now = Date.now()): Promise<OntologySnapshot> {
    let accepted = 0;
    let overrides = 0;
    for (const ev of this.feedback) {
      if (ev.kind === "accepted_as_is") accepted++;
      else overrides++;
    }
    const total = accepted + overrides;
    const { snapshot } = await projectWorkspaceSnapshot({
      workspaceId: this.workspaceId,
      sources: [...this.sources.values()],
      objects: [...this.objects.values()].map((o) => ({
        id: o.id,
        source: o.ref.source,
        objectType: o.objectType,
        key: o.ref.key,
        label: o.label,
        audience: o.audience,
        meta: o.meta,
        evidence: o.evidence,
      })),
      links: [...this.links.values()],
      onlineAcceptRate: total > 0 ? accepted / total : undefined,
      now,
    });
    return snapshot;
  }
}
