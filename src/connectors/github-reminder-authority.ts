import { bindAuthority } from "../connector-authority";
import { scopeName, type Scope } from "../events";
import { githubAdapterDigest } from "./github-adapter-digest";
import { grantName } from "./github-grant";
import type { Ctx, Frozen } from "./declarations";
import type { ReminderGrant } from "./types";
import type { readingIdentity } from "./github-read";
import { personalExecutor } from "./github-authority-shadow";

/** The read owner already selected exactly one basis via reminderGrant(). Freeze its
 * stable repository and original setter. An ineligible requested kind cannot cause fallback. */
export async function githubReminderAuthority(
  scope: Scope,
  origin: Record<string, string>,
  setter: string,
  place: string | null,
  event: string,
  repoId: number,
  observation: () => ReminderGrant | null,
) {
  const ctx: Ctx = {
    tenant: scope.tenant,
    agent: scope.tenant,
    event,
    trace: event,
    person: null,
    definitionDigest: githubAdapterDigest,
    entry: { issuer: "feishu", realm: JSON.stringify([origin.app_id, origin.tenant_key]), subject: setter },
    place: JSON.stringify([scopeName(scope), place]),
    resource: String(repoId),
  };
  const base = {
    connector: "github",
    entry: { ...ctx.entry },
    place: ctx.place,
    resource: ctx.resource,
    basisRevision: event,
  };
  const grant =
    origin.app_id &&
    origin.tenant_key &&
    (await grantName({
      tenant: scope.tenant,
      chat_app_id: origin.app_id,
      tenant_key: origin.tenant_key,
      open_id: setter,
    }));
  function executor(): Frozen | null {
    const item = observation();
    if (
      !grant ||
      !item ||
      item.repo_id !== repoId ||
      item.setter !== setter ||
      item.place !== place ||
      item.withdrawn ||
      item.paused
    )
      return null;
    const basis = item.basis;
    if (basis.kind === "anonymous") return { ...base, kind: "anonymous" };
    if (basis.kind === "chat-bound")
      return {
        ...base,
        kind: "installation",
        account: basis.installation,
        grant: basis.installation,
        generation: basis.under,
      };
    return personalExecutor({ ...ctx, entry: { ...base.entry } }, { ...basis, grant });
  }
  return { ctx: structuredClone(ctx), ports: bindAuthority(ctx, "github", "account", { executor }) };
}

export async function observeReminder(
  scope: Scope,
  origin: Record<string, string>,
  setter: string,
  place: string | null,
  event: string,
  item: ReminderGrant,
  choice: Awaited<ReturnType<typeof readingIdentity>>,
) {
  const { ctx, ports } = await githubReminderAuthority(
    scope,
    origin,
    setter,
    place,
    event,
    item.repo_id,
    () => item,
  );
  const selected = await ports.resolve(ctx, "account", ["anonymous", "installation", "personalOAuth"]);
  const live =
    choice.kind === "public"
      ? "anonymous"
      : choice.kind === "chat-bound"
        ? "installation"
        : choice.kind === "personal"
          ? "personalOAuth"
          : null;
  if ((selected?.kind ?? null) !== live)
    console.warn(
      JSON.stringify({
        connector_authority: "shadow",
        port: "resolve",
        live,
        shadow: selected?.kind ?? null,
      }),
    );
}
