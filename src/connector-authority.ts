import type { Ctx, Entry, Frozen, HostPorts, Proof, Readiness } from "./connectors/declarations";

export type AuthorityPorts = Pick<HostPorts, "resolve" | "stands" | "mayDisclose" | "readiness">;
type Observations = {
  // Read the owner's latest observation. No lookup through a linked person.
  executor?: () => Frozen | null;
  disclosure?: () => { destination: string; sources: readonly Proof[] } | null;
  readiness?: (needs: string[]) => Readiness | null;
};
const sameEntry = (a: Entry, b: Entry) =>
  a.issuer === b.issuer && a.realm === b.realm && a.subject === b.subject;
const sameInvocation = (a: Ctx, b: Ctx) =>
  sameEntry(a.entry, b.entry) &&
  a.tenant === b.tenant &&
  a.agent === b.agent &&
  a.event === b.event &&
  a.trace === b.trace &&
  a.definitionDigest === b.definitionDigest &&
  a.place === b.place &&
  a.resource === b.resource;
const unknown = (): Readiness => ({
  state: "unknown",
  required: { events: [], permissions: {} },
  granted: null,
  observedAt: null,
  fixLink: null,
});
const sourceKey = (p: Proof) => JSON.stringify([p.source, p.revision, p.resource]);

export function bindAuthority(
  ctx: Ctx,
  connector: string,
  connection: string,
  owner: Observations,
): AuthorityPorts {
  const origin = structuredClone(ctx);
  const current = (at: Ctx) => {
    if (!sameInvocation(origin, at)) return null;
    const f = owner.executor?.();
    return f &&
      f.connector === connector &&
      sameEntry(origin.entry, f.entry) &&
      f.place === origin.place &&
      f.resource === origin.resource &&
      f.basisRevision
      ? f
      : null;
  };
  return {
    async resolve(at, key, eligible) {
      if (key !== connection) return null;
      const f = current(at);
      return f && eligible.includes(f.kind) ? structuredClone(f) : null;
    },
    async stands(at, held) {
      const f = current(at);
      return (
        !!f &&
        f.connector === held.connector &&
        sameEntry(f.entry, held.entry) &&
        f.place === held.place &&
        f.resource === held.resource &&
        f.basisRevision === held.basisRevision &&
        f.kind === held.kind &&
        f.account === held.account &&
        f.generation === held.generation &&
        f.grant === held.grant
      );
    },
    async mayDisclose(at, claims, destination) {
      if (!destination || !sameInvocation(origin, at)) return false;
      const seen = owner.disclosure?.();
      if (seen?.destination !== destination) return false;
      const sources = seen.sources;
      // The owner knows the complete source set. Omitting a restricted source must not help.
      if (!sources || sources.length !== claims.length) return false;
      const verified = new Map(sources.map((p) => [sourceKey(p), p]));
      if (verified.size !== sources.length) return false;
      for (const c of claims) {
        const key = sourceKey(c),
          p = verified.get(key);
        if (
          !p ||
          !p.audiences.includes(destination) ||
          !c.audiences.includes(destination) ||
          !c.audiences.every((a) => p.audiences.includes(a))
        )
          return false;
        verified.delete(key);
      }
      return true;
    },
    async readiness(at, key, needs) {
      if (!sameInvocation(origin, at) || key !== connection) return unknown();
      const seen = owner.readiness?.(needs);
      return seen ? structuredClone(seen) : unknown();
    },
  };
}
