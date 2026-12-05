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

export interface WorkspaceRoom {
  channel: string;
  channelName: string;
  name: string;
  path: string;
}

export function webRooms(agent?: Agent): WorkspaceRoom[] {
  // The session currently grants one private web conversation per accessible agent.
  return agent
    ? [{ channel: "web", channelName: "网页", name: "我的网页对话", path: "/a/" + agent.id }]
    : [];
}

export function groupRooms(rooms: WorkspaceRoom[]) {
  const groups = new Map<string, { id: string; name: string; rooms: WorkspaceRoom[] }>();
  for (const room of rooms) {
    const group = groups.get(room.channel) ?? {
      id: room.channel,
      name: room.channelName,
      rooms: [],
    };
    group.rooms.push(room);
    groups.set(group.id, group);
  }
  return [...groups.values()];
}
