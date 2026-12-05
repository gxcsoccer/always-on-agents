import { githubDispatchModes } from "./github-dispatch-modes";
import { bindAuthority } from "../connector-authority";
import { shadow } from "../connector-shadow";
import type { Env } from "../env";
import { scopeName, type Scope } from "../events";
import { compileCatalog } from "./declarations/compile";
import type { Binding, Ctx, Frozen, Slot } from "./declarations";
import type { ToolContext } from "./types";

type ReadTool = "github_read" | "github_api";

async function compileGithub() {
  const { declarationBundles } = await import("../agent.config");
  const { githubPins: pins } = await import("./github-declarations");
  const registrations = declarationBundles.filter(r => r.bundle.connector === "github");
  const { bundles: [entry] } = await compileCatalog(registrations);
  if (!entry) throw new Error("GitHub declarations are unavailable");
  const executors = new Map(registrations[0].bindings.map(b => [b.name, b]));
  function binding<S extends Slot>(name: string, slot: S) {
    const handler = executors.get(name);
    if (handler?.slot !== slot) throw new Error("missing GitHub binding for " + slot);
    return handler as Extract<Binding, { slot: S }>;
  }
  const declarations = entry.bundle.declarations;
  const channel = declarations.find(d => d.kind === "channel" && d.key === "repository");
  if (channel?.kind !== "channel" || channel.delivery === "none") throw new Error("missing GitHub reply channel");
  const connection = declarations.find(d => d.kind === "connection" && d.key === channel.connection);
  if (connection?.kind !== "connection") throw new Error("missing GitHub channel or connection");
  const connectionKey = connection.key;
  const reads = declarations.filter(d => d.kind === "tool" && d.tier === "read");
  function read(key: ReadTool) {
    const tool = reads.find(d => d.key === key);
    if (!tool || tool.kind !== "tool" || tool.tier !== "read" || tool.connection !== connectionKey)
      throw new Error("missing GitHub read declaration");
    return tool;
  }
  function write(key: string) {
    const tool = declarations.find(d => d.kind === "tool" && d.key === key);
    if (tool?.kind !== "tool" || tool.tier === "read" || tool.connection !== connectionKey)
      throw new Error("missing GitHub write declaration");
    return tool;
  }
  const triggers = Object.freeze(declarations.filter(d => d.kind === "trigger" && d.connection === connectionKey));
  function trigger(key: string) {
    const found = triggers.find(d => d.key === key);
    if (!found || found.kind !== "trigger") throw Error("missing GitHub trigger declaration");
    return found;
  }
  return { digest: entry.digest, channel, connection, read, write, pins, binding, triggers, trigger };
}
export type GithubCatalogue = Awaited<ReturnType<typeof compileGithub>>;
let compiled: GithubCatalogue | undefined;
// Cache only completed immutable definitions. In-flight work belongs to its Worker request.
export async function githubCatalogue() { return compiled ?? (compiled = await compileGithub()); }

export function githubDispatchMode(env: Env) {
  return githubDispatchModes(env?.CONNECTOR_DECLARATIONS).read;
}

/** Both dispatchers plan against the same verified observation. Only the returned
 * executor runs. A comparison never repeats a network call, invitation or outbox claim. */
export function githubDispatch<T>(
  env: Env, surface: string, native: () => T | Promise<T>, declared: (c: GithubCatalogue) => T | Promise<T>,
  equal: (a: T, b: T) => boolean = Object.is,
): Promise<T> {
  return dispatch(githubDispatchMode(env), surface, native, declared, equal);
}

export function githubWriteMode(env: Env) {
  return githubDispatchModes(env?.CONNECTOR_DECLARATIONS).write;
}
export function githubWriteDispatch<T>(env: Env, surface: string, native: () => T | Promise<T>,
  declared: (c: GithubCatalogue) => T | Promise<T>, equal: (a: T, b: T) => boolean = Object.is) {
  return dispatch(githubWriteMode(env), surface, native, declared, equal);
}

async function dispatch<T>(mode: ReturnType<typeof githubDispatchMode | typeof githubWriteMode>, surface: string,
  native: () => T | Promise<T>, declared: (c: GithubCatalogue) => T | Promise<T>, equal: (a: T, b: T) => boolean): Promise<T> {
  if (mode === "off") return native();
  const fromBundle = async () => declared(await githubCatalogue());
  const [serve, compare] = (mode === "github-read" || mode === "github-write") ? [fromBundle, native] : [native, fromBundle];
  let result: T;
  try {
    result = await serve();
  } catch (error) {
    // Report a broken serving plan too. The comparison cannot take over a live action.
    await shadow(async () => {
      try {
        await compare();
      } catch (other) {
        if (other instanceof Error && error instanceof Error && other.name === error.name && other.message === error.message) return;
      }
      console.warn(JSON.stringify({ connector_authority: "shadow", port: surface, mismatch: true }));
    });
    throw error;
  }
  await shadow(async () => {
    if (!equal(result, await compare())) console.warn(JSON.stringify({ connector_authority: "shadow", port: surface, mismatch: true }));
  });
  return result;
}

export function offeredGithubReads(env: Env, offered: string[]) {
  return githubDispatch(env, "offered", () => offered, c => offered.filter(name => {
    if (name !== "github_read" && name !== "github_api") return true;
    return c.read(name).identities.length > 0;
  }), (a, b) => a.length === b.length && a.every((v, i) => b[i] === v));
}

type ReadOrigin = Pick<ToolContext, "scope" | "origin" | "person" | "sessionKey" | "callId">;
export type ReadEntry = Pick<Ctx,"tenant" | "event" | "trace" | "entry" | "place" | "person">;
export function chatReadEntry(context: ReadOrigin): ReadEntry {
  const { scope, person, origin, sessionKey, callId } = context;
  return { tenant: scope.tenant, event: callId || crypto.randomUUID(), trace: callId, person: null,
    entry: { issuer: "feishu", realm: JSON.stringify([origin.app_id, origin.tenant_key]), subject: person },
    place: JSON.stringify([scopeName(scope), sessionKey]) };
}
export function discussionReadEntry(scope: Scope, address: Record<string, string>): ReadEntry {
  return { tenant: scope.tenant, event: address.subject || crypto.randomUUID(), trace: address.revision, person: null,
    entry: { issuer: "github", realm: scope.id, subject: address.account }, place: JSON.stringify([scopeName(scope), address.number]) };
}
/** The grant owner has rechecked the public-read condition for this exact conversation.
 * The host consumes its result once, before returning the filtered data. */
export function discloseGithubRead(env: Env, entry: ReadEntry, resource: string, condition: string, generation: number, stands: boolean) {
  return githubDispatch(env, "mayDisclose", () => stands, async c => {
    const ctx: Ctx = { ...entry, agent: entry.tenant, definitionDigest: c.digest, resource };
    const proof = { source: condition, resource, revision: String(generation), audiences: stands ? [ctx.place] : [] };
    const ports = bindAuthority(ctx, "github", c.connection.key, { disclosure: () => ({ destination: ctx.place, sources: [proof] }) });
    return ports.mayDisclose(ctx, [proof], ctx.place);
  });
}
type ObservedCredential = Pick<Extract<Frozen, {kind: "anonymous"}>, "kind">
  | Pick<Exclude<Frozen, {kind: "anonymous"}>, "kind" | "account" | "generation" | "grant">;

/** Called at the credential owner with facts it already verified. Resolution consumes
 * the compiled tool and connection restrictions without inspecting a token or fetching it again. */
export function permitsGithubRead(env: Env, tool: ReadTool, entry: ReadEntry, resource: string, credential: ObservedCredential) {
  return githubDispatch(env, "resolve", () => true, async c => {
    const declaration = c.read(tool);
    const ctx: Ctx = { ...entry, agent: entry.tenant, definitionDigest: c.digest, resource };
    const frozen: Frozen = { ...credential, connector: "github", entry: ctx.entry, resource, place: ctx.place, basisRevision: ctx.event };
    const eligible = declaration.identities.filter(kind => kind === "anonymous"
      ? c.connection.anonymousPublicRead : c.connection.identities.some(i => i.kind === kind));
    const ports = bindAuthority(ctx, "github", c.connection.key, { executor: () => frozen });
    return !!await ports.resolve(ctx, declaration.connection, eligible);
  });
}

export function permitsInstallationRead(env: Env, tool: ReadTool, entry: ReadEntry, resource: string, issued: { installation?: string; expires_at: number }, basis?: string) {
  // The token owner has just checked coverage. Its expiry and the chat link (where
  // present) scope this ephemeral proof to this read; it is never persisted or reused.
  const installation = issued.installation;
  if (!installation) return Promise.resolve(false);
  return permitsGithubRead(env, tool, entry, resource, { kind: "installation", account: installation, grant: installation,
    generation: JSON.stringify([basis, issued.expires_at]) });
}
