import type { MemberRole } from "../../../src/web/member-types";
export type Agent = { id: string; name: string; role: MemberRole };
export interface Viewer {
  email: string;
  agents: Agent[];
}
export const roleName: Record<MemberRole, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "一般成员",
};
export const canManageAgent = (agent?: Agent) => agent?.role === "admin" || agent?.role === "owner";
