import { useState } from "react";
import { DropdownMenu } from "radix-ui";
import {
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconMessages,
  IconWorld,
} from "@tabler/icons-react";
import { Badge, Glyph, Sidebar, SidebarRow } from "../ui";
import { WorkbenchIcon } from "./WorkbenchIcon";
import avatar from "../../../../brand/avatars-blob/png/manbo.png";
import {
  canManageAgent,
  groupRooms,
  roleName,
  type WorkspaceRoom,
  type Agent,
  type Viewer,
} from "../workspace";
import { WORK_PAGE_SIZE, attentionFor, updatedLabel, type WorkSummary } from "../work";

export function WorkspaceSidebar({
  viewer,
  agent,
  compact,
  area,
  membersPage,
  rooms,
  path,
  workId,
  works,
  navigate,
}: {
  viewer: Viewer;
  agent?: Agent;
  compact: boolean;
  area: "chat" | "works" | "settings" | "account";
  membersPage?: boolean;
  rooms: WorkspaceRoom[];
  path: string;
  workId?: string;
  works?: Pick<WorkSummary, "id" | "title" | "state" | "needsMe" | "updatedAt">[];
  navigate: (path: string) => void;
}) {
  const base = agent ? "/a/" + agent.id : "";
  const managing = area === "settings";
  const attention = works?.filter((work) => work.needsMe).length ?? 0;
  const [closed, setClosed] = useState<string[]>([]);
  const channels = groupRooms(rooms);
  const picker = viewer.agents.length > 0 && (
    <div className="side-top">
      <DropdownMenu.Root>
        <DropdownMenu.Trigger
          className="menu-trigger workspace-picker"
          aria-label={"切换工作台，" + (agent?.name ?? "我的 agent")}
          title={agent?.name ?? "切换工作台"}
        >
          <img src={avatar} alt="" />
          {!compact && (
            <>
              <strong>{agent?.name ?? "我的 agent"}</strong>
              <WorkbenchIcon name="switchWorkspace" />
            </>
          )}
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="menu identity-menu workspace-menu"
            aria-label="工作台"
            align="start"
            side={compact ? "right" : "bottom"}
            sideOffset={6}
            collisionPadding={8}
          >
            {viewer.agents.map((a) => (
              <DropdownMenu.Item
                key={a.id}
                aria-current={a.id === agent?.id ? "true" : undefined}
                onSelect={() =>
                  navigate(
                    "/a/" +
                      a.id +
                      (managing
                        ? membersPage && canManageAgent(a)
                          ? "/settings/members"
                          : "/settings"
                        : ""),
                  )
                }
              >
                <img className="menu-avatar" src={avatar} alt="" />
                <span className="menu-identity">
                  <strong>{a.name}</strong>
                  <small>{roleName[a.role]}</small>
                </span>
                {agent?.id === a.id && <WorkbenchIcon name="done" />}
              </DropdownMenu.Item>
            ))}
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
    </div>
  );
  return (
    <Sidebar
      name={agent?.name ?? "工作台"}
      header={picker || undefined}
      compact={compact}
      settingsCurrent={managing}
      onSettings={() => navigate(base + "/settings")}
    >
      {agent && (
        <>
          <SidebarRow
            label="全部工作"
            icon={IconFolder}
            compact={compact}
            current={area === "works" && !workId}
            onClick={() => navigate(base + "/works")}
            end={
              works && (
                <Badge
                  count={works.length}
                  label={`共 ${works.length} 件工作，${attention} 件待确认`}
                  needsAttention={attention > 0}
                />
              )
            }
          />
          {works?.slice(0, WORK_PAGE_SIZE).map((work) => (
            <SidebarRow
              key={work.id}
              sub
              compact={compact}
              label={work.title}
              description={work.title + "，" + work.state}
              current={workId === work.id}
              end={
                <span className="workspace-nav-meta" data-level={attentionFor(work)}>
                  {work.state === "已完成" ? updatedLabel(work.updatedAt) : work.state}
                </span>
              }
              onClick={() => navigate(base + "/works/" + encodeURIComponent(work.id))}
            />
          ))}
        </>
      )}
      {channels.map((channel) => (
        <div className="workspace-channel" key={channel.id}>
          <SidebarRow
            label={channel.name}
            icon={channel.id === "web" ? IconWorld : IconMessages}
            compact={compact}
            expanded={compact ? undefined : !closed.includes(channel.id)}
            current={compact && area === "chat" && channel.rooms.some((room) => room.path === path)}
            end={
              !compact && (
                <Glyph
                  inline
                  icon={closed.includes(channel.id) ? IconChevronRight : IconChevronDown}
                />
              )
            }
            onClick={() => {
              if (compact) navigate(channel.rooms[0].path);
              else
                setClosed((ids) =>
                  ids.includes(channel.id)
                    ? ids.filter((id) => id !== channel.id)
                    : [...ids, channel.id],
                );
            }}
          />
          {!closed.includes(channel.id) &&
            channel.rooms.map((room) => (
              <SidebarRow
                key={room.path}
                sub
                compact={compact}
                label={room.name}
                current={area === "chat" && room.path === path}
                onClick={() => navigate(room.path)}
              />
            ))}
        </div>
      ))}
    </Sidebar>
  );
}
