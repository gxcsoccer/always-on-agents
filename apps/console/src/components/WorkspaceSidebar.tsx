import { Input, Tooltip } from "../ui/controls";
import { type ReactNode, useState } from "react";
import { DropdownMenu } from "radix-ui";
import {
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconMessageCircle,
  IconWebhook,
  IconSearch,
  IconGitBranch,
  IconArrowLeft,
  IconBrandGithub,
  IconLock,
  IconUsers,
  IconUser,
  IconMessages,
  IconWorld,
} from "../ui/icons";
import { Badge, Glyph, IconButton, Sidebar, SidebarRow } from "../ui";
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

import type { WorkSummary } from "../work";
import { DirectoryNotice, DirectoryScope, type DirectoryRead } from "../PlaceDirectory";

export function WorkspaceSidebar({
  viewer,
  agent,
  compact,
  area,
  returnAddress,
  managedChannel,
  membersPage,
  rooms,
  path,
  waitingCount,
  works,
  directory,
  directoryCursor,
  showDirectoryNotices = true,
  openDirectory,
  toggle,
  expand,
  navigate,
}: {
  viewer: Viewer;
  agent?: Agent;
  compact: boolean;
  area: "chat" | "works" | "settings" | "account";
  returnAddress: string;
  managedChannel?: { id:string; display_name:string };
  membersPage?: boolean;
  rooms: WorkspaceRoom[];
  path: string;
  waitingCount: number;
  works: WorkSummary[];
  directory: DirectoryRead;
  directoryCursor?: string;
  showDirectoryNotices?: boolean;
  openDirectory: (cursor?: string) => void;
  toggle?: ReactNode;
  expand: () => void;
  navigate: (path: string) => void;
}) {
  const base = agent ? "/a/" + agent.id : "";
  const managing = area === "settings";
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [searching, search] = useState(false);
  const [query, setQuery] = useState("");
  const [full, setFull] = useState<string[]>([]);
  const term = searching ? query.trim().toLocaleLowerCase() : "";
  const matches = (value: string) => value.toLocaleLowerCase().includes(term);
  const filteredWorks = works.filter((work) => matches(work.title));
  const channels = groupRooms(
    rooms.filter((room) => matches(room.name) || matches(room.channelName)),
  );
  const pickerLabel = "切换工作台，" + (agent?.name ?? "我的 agent");
  const picker = viewer.agents.length > 0 && (
    <div className="side-top">
      <DropdownMenu.Root>
        {compact ? (
          <Tooltip side="right" label={pickerLabel}>
            <DropdownMenu.Trigger aria-describedby={undefined} className="aoa-action menu-trigger workspace-picker" aria-label={pickerLabel}>
              <img src={avatar} alt="" />
            </DropdownMenu.Trigger>
          </Tooltip>
        ) : (
          <DropdownMenu.Trigger className="aoa-action menu-trigger workspace-picker" aria-label={pickerLabel}>
            <img src={avatar} alt="" />
            <strong>{agent?.name ?? "我的 agent"}</strong>
            <WorkbenchIcon name="switchWorkspace" />
          </DropdownMenu.Trigger>
        )}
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
  if (managing) {
    return (
      <Sidebar
        name="设置"
        compact={compact}
        header={
          <>
            <SidebarRow
              label="回到工作"
              icon={IconArrowLeft}
              compact={compact}
              onClick={() => navigate(returnAddress)}
            />
            {toggle}
          </>
        }
      >
        {picker}
        {agent && (
          <>
            <div className="settings-channels">
              {!compact && <p className="settings-group-label">渠道</p>}
              <SidebarRow
                label="GitHub"
                icon={IconBrandGithub}
                compact={compact}
                current={path === base + "/settings/github"}
                onClick={() => navigate(base + "/settings/github")}
              />
              {managedChannel && <SidebarRow label={managedChannel.display_name} icon={IconMessages} compact={compact}
                current={path === base + "/settings/channels/" + managedChannel.id}
                onClick={() => navigate(base + "/settings/channels/" + managedChannel.id)} />}
            </div>
            {canManageAgent(agent) && (
              <SidebarRow
                label="成员"
                icon={IconUsers}
                compact={compact}
                current={membersPage}
                onClick={() => navigate(base + "/settings/members")}
              />
            )}
            <SidebarRow
              label="我的授权"
              icon={IconLock}
              compact={compact}
              current={path.startsWith(base + "/settings/authorizations")}
              onClick={() => navigate(base + "/settings/authorizations")}
            />
          </>
        )}
        <SidebarRow
          label="账号"
          icon={IconUser}
          compact={compact}
          current={path === base + "/settings/account" || !agent}
          onClick={() => navigate(base ? base + "/settings/account" : "/settings")}
        />
      </Sidebar>
    );
  }
  return (
    <Sidebar
      name={agent?.name ?? "工作台"}
      header={
        <>
          {picker}
          {agent && (
            <IconButton
              label="搜索会话和工作"
              aria-expanded={searching && !compact}
              icon={IconSearch}
              onClick={() => {
                if (compact) expand();
                search(compact || !searching);
                setQuery("");
              }}
            />
          )}
          {toggle}
        </>
      }
      compact={compact}
      onSettings={() => navigate(base + "/settings")}
    >
      {searching && !compact && (
        <Input
          className="directory-search"
          aria-label="搜索本页会话和工作"
          placeholder="搜索本页会话和工作"
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              search(false);
              setQuery("");
              e.currentTarget
                .closest("nav")
                ?.querySelector<HTMLButtonElement>('[aria-label="搜索会话和工作"]')
                ?.focus();
            }
          }}
        />
      )}
      {agent && !term && (
        <SidebarRow
          label="对话"
          icon={IconMessageCircle}
          compact={compact}
          current={path === base}
          onClick={() => navigate(base)}
        />
      )}
      {agent && (!term || filteredWorks.length > 0) && (
        <div className="directory-group">
          <SidebarRow
            label="全部工作"
            icon={IconFolder}
            compact={compact}
            current={path === base + "/works"}
            onClick={() => navigate(base + "/works")}
            hint={waitingCount > 0 ? `当前网页私聊有 ${waitingCount} 件待你处理` : undefined}
            end={
              waitingCount > 0 && (
                <Badge
                  count={waitingCount}
                  suffix={compact ? undefined : "待确认"}
                  needsAttention
                  label={`当前网页私聊有 ${waitingCount} 件待你处理`}
                />
              )
            }
          />
          {(term ? filteredWorks : filteredWorks.slice(0, 3)).map((work) => {
            const href = base + "/works/" + encodeURIComponent(work.id);
            return (
              <SidebarRow
                sub
                compact={compact}
                key={work.id}
                label={work.title}
                current={path === href}
                onClick={() => navigate(href)}
              />
            );
          })}
        </div>
      )}
      {channels.filter((c) => c.id === "feishu").map(renderChannel)}
      {!compact &&
        showDirectoryNotices &&
        (!term || matches("飞书")) &&
        !channels.some((c) => c.id === "feishu") &&
        (directory.data?.notices?.includes("large_groups_omitted") ||
          directory.data?.incomplete) && (
          <section aria-label="飞书" className="directory-group">
            <div className="directory-channel-label">
              <Glyph icon={IconMessages} />
              飞书
            </div>
            <DirectoryScope read={directory} />
          </section>
        )}
      {channels.filter((c) => c.id !== "feishu" && c.id !== "web").map(renderChannel)}
      {agent && (!term || matches("工作流")) && (
        <SidebarRow
          label="工作流"
          icon={IconGitBranch}
          compact={compact}
          current={path.startsWith(base + "/workflows")}
          onClick={() => navigate(base + "/workflows")}
        />
      )}
      {channels.filter((c) => c.id === "web").map(renderChannel)}
      {term && !channels.length && !filteredWorks.length && !matches("工作流") && (
        <p className="directory-notice">本页没有匹配项。</p>
      )}
      {!compact && showDirectoryNotices && (
        <DirectoryNotice
          read={directory}
          cursor={directoryCursor}
          first={() => openDirectory()}
          next={openDirectory}
        />
      )}
    </Sidebar>
  );

  function renderChannel(channel: ReturnType<typeof groupRooms>[number]) {
    const active = channel.rooms.some((room) => room.path === path && path !== base);
    const expanded = !!term || (openGroups[channel.id] ?? (channel.id === "feishu" || active));
    const all = !!term || full.includes(channel.id);
    const shown = all
      ? channel.rooms
      : channel.rooms.filter((room, i) => i < 3 || room.path === path);
    const exact = !directoryCursor && !directory.data?.nextCursor && !directory.data?.incomplete;
    const icon =
      channel.id === "web"
        ? IconWorld
        : channel.id === "github"
          ? IconBrandGithub
          : channel.id === "webhook"
            ? IconWebhook
            : IconMessages;
    return (
      <div className="directory-group" key={channel.id}>
        <SidebarRow
          label={channel.name}
          icon={icon}
          compact={compact}
          expanded={compact ? undefined : expanded}
          end={!compact && <Glyph inline icon={expanded ? IconChevronDown : IconChevronRight} />}
          onClick={() => {
            if (compact) expand();
            setOpenGroups((groups) => ({ ...groups, [channel.id]: compact || !expanded }));
          }}
        />
        {expanded &&
          shown.map((room) => (
            <SidebarRow
              key={room.path}
              sub
              compact={compact}
              label={room.name}
              current={room.path === path && path !== base}
              onClick={() => navigate(room.path)}
            />
          ))}
        {expanded && !compact && !term && channel.rooms.length > 3 && (
          <SidebarRow
            sub
            label={
              all ? "收起会话" : exact ? `全部 ${channel.rooms.length} 个会话 ›` : "展开本页会话 ›"
            }
            onClick={() =>
              setFull((ids) => (all ? ids.filter((id) => id !== channel.id) : [...ids, channel.id]))
            }
          />
        )}
        {!compact && showDirectoryNotices && channel.id === "feishu" && (
          <DirectoryScope read={directory} />
        )}
      </div>
    );
  }
}
