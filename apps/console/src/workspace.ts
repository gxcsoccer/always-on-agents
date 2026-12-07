import { createContext } from "react";
import { canManageRole } from "../../../src/web/member-types";
import type { Place } from "../../../src/channel-directory-types";
import type { MemberRole } from "../../../src/web/member-types";
export type Agent = {
  id: string;
  name: string;
  role: MemberRole;
  private_history_available?: boolean;
  chat_channels: { id: string; display_name: string; linking?: "oauth" | "code" }[];
};
export interface Viewer {
  email: string;
  agents: Agent[];
}
type SessionAgent = Omit<Agent, "chat_channels"> & Partial<Pick<Agent, "chat_channels">>;
export type SessionResponse = { email: string; agents: SessionAgent[] };

/** Older session responses predate workspace channel metadata. Normalize once on receipt. */
export function sessionViewer(session: SessionResponse): Viewer {
  return { ...session, agents: session.agents.map(agent => ({ ...agent, chat_channels: agent.chat_channels ?? [] })) };
}

export const roleName: Record<MemberRole, string> = {
  owner: "所有者",
  admin: "管理员",
  member: "一般成员",
};
export const canManageAgent = (agent?: Agent) => canManageRole(agent?.role);

export interface WorkspaceRoom {
  channel: string;
  channelName: string;
  name: string;
  path: string;
}

export function usesCommandKey() {
  return /Mac|iPhone|iPad|iPod/.test(navigator.platform);
}

export function workspaceChannelName(agent: Agent | undefined, id: string) {
  return agent?.chat_channels.find(channel => channel.id === id)?.display_name ||
    (id === "github" ? "GitHub" : id === "webhook" ? "Webhook" : id === "web" ? "网页" : "聊天渠道");
}

export function workspaceRooms(
  agent: Agent | undefined,
  places: Place[],
  pathFor: (id: string) => string,
): WorkspaceRoom[] {
  if (!agent) return [];
  return places.map(place => {
    const channel = place.channel.startsWith("feishu_") ? "feishu" : place.channel;
    return { channel, channelName: workspaceChannelName(agent, channel), name: place.name, path: pathFor(place.id) };
  });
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

export const WorkspaceChannels = createContext<Agent["chat_channels"]>([]);
