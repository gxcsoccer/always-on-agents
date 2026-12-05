import type { AdapterPorts, Binding, CapabilityFacts, Ctx, Frozen, Json, Proof } from "./declarations";
import type { Registration } from "./declarations/compile";
import { gitlabAdapterDigest } from "./gitlab-adapter-digest";
import { gitlabBundle } from "./gitlab/bundle";
import en from "./gitlab/skills/changes.md";
import zh from "./gitlab/skills/changes.zh-CN.md";

const fields = (value: Json | undefined) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const ref = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const sha = (value: unknown): value is string => typeof value === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);

function projectId(resource: string) {
  const url = URL.canParse(resource) ? new URL(resource) : null;
  const id = Number(url?.pathname.split("/").pop());
  return url?.protocol === "https:" && positive(id) && resource === url.origin + "/api/v4/projects/" + id ? id : null;
}
function mergeRequest(resource: string, input: Json) {
  const { project, iid } = fields(input);
  if (!positive(project) || project !== projectId(resource) || !positive(iid) ||
      Object.keys(fields(input)).some(key => key !== "project" && key !== "iid")) throw Error("unexpected merge request target");
  return resource + "/merge_requests/" + iid;
}

// The owner supplies grant state for this verified entry and project, and checks the
// exact grant generation on every provider read. No live owner is installed.
async function access(ports: AdapterPorts, ctx: Ctx) {
  if (!projectId(ctx.resource)) return null;
  const { data } = await ports.provider("project.access", { tenant: ctx.tenant, entry: ctx.entry, place: ctx.place, resource: ctx.resource });
  const grant = fields(data);
  if (grant.resource !== ctx.resource || grant.visible !== true || grant.scope !== "read_api" ||
      !ref(grant.account) || !ref(grant.grant) || !ref(grant.generation) || !ref(grant.basisRevision)) return null;
  return { account: grant.account, grant: grant.grant, generation: grant.generation, basisRevision: grant.basisRevision };
}
function sameTarget(ctx: Ctx, account: Frozen) {
  return account.connector === "gitlab" && account.place === ctx.place && account.resource === ctx.resource &&
    projectId(ctx.resource) !== null && account.entry.issuer === ctx.entry.issuer &&
    account.entry.realm === ctx.entry.realm && account.entry.subject === ctx.entry.subject;
}
async function stands(ports: AdapterPorts, ctx: Ctx, account: Frozen) {
  if (account.kind !== "personalOAuth" || !sameTarget(ctx, account)) return false;
  const current = await access(ports, ctx);
  return current !== null && current.account === account.account && current.grant === account.grant &&
    current.generation === account.generation && current.basisRevision === account.basisRevision;
}
type Granted = Exclude<Frozen, { kind: "anonymous" }>;
async function receiptProof(ports: AdapterPorts, ctx: Ctx, account: Granted, evidence: string): Promise<Proof | null> {
  if (!ref(evidence)) return null;
  const receipt = fields((await ports.provider("read.receipt", { evidence, tenant: ctx.tenant, account, place: ctx.place })).data);
  if (receipt.project !== ctx.resource || receipt.grant !== account.grant || receipt.generation !== account.generation ||
      receipt.place !== ctx.place || !positive(receipt.iid) || !sha(receipt.revision)) return null;
  const audiences = Array.isArray(receipt.audiences) && receipt.audiences.includes(ctx.place) ? [ctx.place] : [];
  return { source: evidence, resource: mergeRequest(ctx.resource, { project: projectId(ctx.resource), iid: receipt.iid }),
    revision: receipt.revision, audiences };
}
const bindings: Binding[] = [
  { name: "personal", slot: "auth", run: async (ports, ctx) => (await access(ports, ctx))?.grant ?? "refused" },
  { name: "scope", slot: "scope", run: async (ports, ctx, account) =>
    await stands(ports, ctx, account) ? { project: ctx.resource, permission: "read" } : null },
  { name: "revoke", slot: "revoke", async run(ports, ctx, account) {
    if (account.kind !== "personalOAuth" || !sameTarget(ctx, account)) return { outcome: "refused", evidence: [] };
    const { data, evidence } = await ports.provider("grant.revoke", { tenant: ctx.tenant, account });
    return data === true ? { outcome: "done", evidence: [evidence] } : { outcome: "refused", evidence: [] };
  } },
  { name: "facts", slot: "observe", async run(ports, ctx, resource): Promise<CapabilityFacts | null> {
    if (ctx.resource !== resource || !projectId(resource)) return null;
    const visible = await access(ports, ctx);
    const hook = (await ports.provider("hook.observed", { tenant: ctx.tenant, resource })).data;
    if (typeof hook !== "boolean") return null;
    return { permissions: visible ? { project: "read" } : {}, events: hook ? ["mergeRequest.changed"] : [] };
  } },
  { name: "fixLink", slot: "fixLink", run: async () => null },
  { name: "read", slot: "read.execute", async run(ports, ctx, account, input, call) {
    const target = mergeRequest(ctx.resource, input);
    if (account.kind !== "personalOAuth" || !await stands(ports, ctx, account)) throw Error("missing project read grant");
    const { data, evidence } = await ports.provider("mergeRequest.get", { tenant: ctx.tenant, account, target, call });
    const mr = fields(data);
    if (mr.project_id !== projectId(ctx.resource) || mr.iid !== fields(input).iid || !sha(mr.sha) ||
        typeof mr.title !== "string" || (mr.description !== null && typeof mr.description !== "string") || !ref(evidence))
      throw Error("unexpected merge request response");
    return { title: mr.title, description: mr.description ?? "", revision: mr.sha, evidence };
  } },
  { name: "source", slot: "source", async run(ports, ctx, account, evidence) {
    const proof = account.kind === "personalOAuth" && await stands(ports, ctx, account)
      ? await receiptProof(ports, ctx, account, evidence) : null;
    if (!proof) throw Error("unknown read evidence");
    return proof;
  } },
  { name: "audience", slot: "audience", async run(ports, ctx, sources, destination) {
    if (destination !== ctx.place || !sources.length) return false;
    const current = await access(ports, ctx);
    if (!current) return false;
    const account: Frozen = { ...current, connector: "gitlab", kind: "personalOAuth",
      entry: ctx.entry, place: ctx.place, resource: ctx.resource };
    for (const source of sources) {
      const checked = await receiptProof(ports, ctx, account, source.source);
      if (!checked || checked.resource !== source.resource || checked.revision !== source.revision ||
          !checked.audiences.includes(destination) || !source.audiences.includes(destination)) return false;
    }
    return true;
  } },
  { name: "projectHook", slot: "channel.verify", async run(ports, payload, source) {
    // The ingress owner ties this receipt to this exact verified payload, configured
    // instance/project and transport delivery ID. Body fields never authenticate it.
    const receipt = fields((await ports.provider("hook.receipt", { source, payload })).data);
    const body = fields(payload), mr = fields(body.object_attributes);
    const project = fields(body.project).id, revision = fields(mr.last_commit).id;
    if (!ref(receipt.resource) || !ref(receipt.delivery) || !positive(project) || projectId(receipt.resource) !== project ||
        body.object_kind !== "merge_request" || mr.target_project_id !== project || !positive(mr.iid) || !sha(revision) ||
        !["open", "reopen", "update", "merge", "close"].includes(String(mr.action))) return null;
    return { project: receipt.resource, resource: mergeRequest(receipt.resource, { project, iid: mr.iid }),
      revision, delivery: receipt.delivery, event: "mergeRequest.changed" };
  } },
  { name: "deliveryKey", slot: "dedupe", async run(_ports, verified) {
    const { project, delivery } = fields(verified);
    if (!ref(project) || !projectId(project) || !ref(delivery)) throw Error("missing verified delivery");
    return JSON.stringify([project, delivery]);
  } },
  { name: "passive", slot: "normalize", async run(_ports, verified) {
    const { event, resource, revision } = fields(verified);
    return event === "mergeRequest.changed" && ref(resource) && sha(revision) ? [{ event, resource, revision }] : [];
  } },
  { name: "noRoute", slot: "routeReply", run: async () => null },
  { name: "noStanding", slot: "standing", run: async () => false },
  { name: "noDelivery", slot: "deliver", run: async () => ({ outcome: "refused", evidence: [] }) },
  { name: "mergeRequest", slot: "resource", run: async (_ports, ctx, input) => mergeRequest(ctx.resource, input) },
  { name: "changed", slot: "match", run: async (_ports, event, resource, revision) => revision === 1 &&
    fields(event).event === "mergeRequest.changed" && fields(event).resource === resource && sha(fields(event).revision) },
];

export const gitlabRegistration: Registration = { bundle: gitlabBundle, bindings, adapterDigest: gitlabAdapterDigest,
  files: { "skills/changes.md": en, "skills/changes.zh-CN.md": zh } };
