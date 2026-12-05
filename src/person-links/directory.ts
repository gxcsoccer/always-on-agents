import type { Env } from "../env";
import { API, tenantAccessToken } from "../connectors/feishu-api";
import type { ChatPerson } from "./types";

/** Use the app's directory scope to check current membership. Never return provider IDs as display labels. */
export async function liveChatName(env:Env, who:ChatPerson):Promise<string|null> {
  try {
    const signal=AbortSignal.timeout(5000);
    const token=await tenantAccessToken(env,who.app,signal);
    const response=await fetch(API+"/contact/v3/users/"+encodeURIComponent(who.subject)+"?user_id_type=open_id",{
      headers:{authorization:"Bearer "+token},signal
    });
    if (!response.ok) return null;
    const answer=await response.json<{code:number;data?:{user?:{open_id?:string;union_id?:string;user_id?:string;tenant_key?:string;name?:string;
      status?:{is_activated?:boolean;is_resigned?:boolean;is_frozen?:boolean;is_exited?:boolean;is_unjoin?:boolean}}}}>();
    const user=answer.data?.user, status=user?.status, name=user?.name?.trim();
    if (answer.code!==0 || !user || user.open_id!==who.subject || (user.tenant_key && user.tenant_key!==who.org) ||
        status?.is_activated!==true || status.is_resigned || status.is_frozen || status.is_exited || status.is_unjoin ||
        !name || name.length>120 || /[\u0000-\u001f\u007f@]/.test(name) || /^(ou_|on_|oc_|cli_)/i.test(name) ||
        [who.subject,who.org,who.app,user.union_id,user.user_id].includes(name)) return null;
    return name;
  } catch {return null;}
}
