import type { Env } from "../env";
import { API, tenantAccessToken, type MembershipBudget } from "../connectors/feishu-api";
import { isOn } from "../connectors/off";
import type { ChatPerson } from "./types";

export type LookupFailure = "permission" | "temporary";
export class LinkLookupUnavailable extends Error {
  constructor(readonly reason: LookupFailure) {
    super(
      reason === "permission"
        ? "Feishu directory access or visibility required"
        : "Identity lookup is temporarily unavailable",
    );
    this.name = "LinkLookupUnavailable";
  }
}

type DirectoryUser = {
  open_id?: string;
  union_id?: string;
  user_id?: string;
  tenant_key?: string;
  name?: string;
  status?: {
    is_activated?: boolean;
    is_resigned?: boolean;
    is_frozen?: boolean;
    is_exited?: boolean;
    is_unjoin?: boolean;
  };
};

/** A definitive non-member and an unavailable source have different effects on a reader. */
export async function liveChatName(env: Env, who: ChatPerson, budget?: MembershipBudget): Promise<string | null> {
  if (!isOn(env, "feishu")) return null;
  try {
    const signal = AbortSignal.timeout(5000),
      token = await tenantAccessToken(env, who.app, signal, budget);
    const url = API + "/contact/v3/users/" + encodeURIComponent(who.subject) + "?user_id_type=open_id";
    if (budget) await budget.reserve("read");
    const response = await fetch(url, { headers: { authorization: "Bearer " + token }, signal });
    if (response.status === 429) budget?.throttled();
    if (response.status === 403) throw new LinkLookupUnavailable("permission");
    if (response.status === 404) return null;
    if (!response.ok) throw new LinkLookupUnavailable("temporary");
    const answer = await response.json<{ code: number; data?: { user?: DirectoryUser } }>();
    if ([20010, 99991672, 99991676, 99991679].includes(answer.code)) throw new LinkLookupUnavailable("permission");
    if (answer.code !== 0) throw new LinkLookupUnavailable("temporary");
    const user = answer.data?.user,
      status = user?.status;
    if (
      !user ||
      (user.open_id && user.open_id !== who.subject) ||
      (user.tenant_key && user.tenant_key !== who.org)
    )
      throw new LinkLookupUnavailable("temporary");
    if (
      status?.is_activated === false ||
      status?.is_resigned ||
      status?.is_frozen ||
      status?.is_exited ||
      status?.is_unjoin
    )
      return null;
    const name = user.name?.trim();
    // Some tenants withhold employment status from apps. Then a readable name stands in for it: a departed
    // member is no longer returned, and a linked person's authorisation stops renewing once they leave.
    if (!user.open_id || (status && status.is_activated !== true) || !name)
      throw new LinkLookupUnavailable("permission");
    if (
      name.length > 120 ||
      /[\u0000-\u001f\u007f@]/.test(name) ||
      /^(ou_|on_|oc_|cli_)/i.test(name) ||
      [who.subject, who.org, who.app, user.union_id, user.user_id].includes(name)
    )
      throw new LinkLookupUnavailable("temporary");
    return name;
  } catch (failure) {
    if (failure instanceof LinkLookupUnavailable) throw failure;
    throw new LinkLookupUnavailable("temporary");
  }
}
