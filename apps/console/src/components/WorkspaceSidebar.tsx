import { Input, Tooltip } from "../ui/controls";
import { type ReactNode, useRef, useState } from "react";
import { flushSync } from "react-dom";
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
} from "../ui/icons";
import { Glyph, Sidebar, SidebarRow } from "../ui";
import { WorkbenchIcon } from "./WorkbenchIcon";
import avatar from "../../../../brand/avatars-blob/png/manbo.png";
import {
  canManageAgent,
  groupRooms,
  workspaceChannelName,
  roleName,
  type WorkspaceRoom,
  type Agent,
  type Viewer,
} from "../workspace";

import type { RecentPlaces } from "../../../../src/channel-directory-types";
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
  recentChannels = [],
  webPlaceOpen = false,
  localBadge,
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
  waitingCount: number | "100+";
  localBadge?: boolean;
  works: WorkSummary[];
  directory: DirectoryRead;
  recentChannels?: RecentPlaces["channels"];
  webPlaceOpen?: boolean;
  showDirectoryNotices?: boolean;
  openDirectory: (channel: string) => void;
  toggle?: ReactNode;
  expand: () => void;
  navigate: (path: string) => void;
}) {
  const base = agent ? "/a/" + agent.id : "";
  const managing = area === "settings";
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [searching, search] = useState(false);
  const searchSlot = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState("");
  const badgeLabel = (localBadge ? "当前网页私聊有 " : "有 ") + waitingCount + " 件待你处理";
  const term = searching && !compact ? query.trim().toLocaleLowerCase() : "";
  const matches = (value: string) => value.toLocaleLowerCase().includes(term);
  const filteredWorks = works.filter((work) => matches(work.title));
  const roomMatches = (room: WorkspaceRoom) => matches(room.name) || matches(room.channelName);
  const webRooms = rooms.filter(room => room.channel === "web");
  const webTotal = recentChannels.find(group => group.channel === "web")?.total;
  const hasWebChildren = (webTotal ?? webRooms.length) > 1;
  const showAllWeb = hasWebChildren && (webTotal == null || webTotal > webRooms.length);
  const chatMatches = matches("对话");
  const showChat = chatMatches || webRooms.some(roomMatches);
  const channels = groupRooms(rooms.filter(room => room.channel !== "web" && roomMatches(room)));
  for (const group of recentChannels) {
    if (group.channel === "web") continue;
    const id = group.channel.startsWith("feishu_") ? "feishu" : group.channel;
    const name = workspaceChannelName(agent, id);
    if (group.total !== 0 && (!term || matches(name)) && !channels.some(ch => ch.id === id)) {
      channels.push({ id, name, rooms: [] });
    }
  }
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
  const header = (
    <>
      {picker}
      {managing ? (
        <SidebarRow label="回到工作" icon={IconArrowLeft} compact={compact} onClick={() => navigate(returnAddress)} />
      ) : agent && (
        <div className="sidebar-search" ref={searchSlot}>
          {searching && !compact ? (
            <label className="aoa-nav aoa-field-target">
              <Input insideLabel className="directory-search" aria-label="搜索本页会话和工作"
                placeholder="搜索会话和工作" autoFocus value={query}
                onChange={event => setQuery(event.target.value)}
                onBlur={() => { if (!query.trim()) search(false); }}
                onKeyDown={event => {
                  if (event.key !== "Escape" || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  flushSync(() => { setQuery(""); search(false); });
                  searchSlot.current?.querySelector("button")?.focus();
                }} />
              <Glyph icon={IconSearch} />
            </label>
          ) : (
            <SidebarRow label="搜索会话和工作" icon={IconSearch} compact={compact} onClick={() => {
              if (compact) expand();
              setQuery("");
              search(true);
            }} />
          )}
        </div>
      )}
      {toggle}
    </>
  );
  if (managing) {
    return (
      <Sidebar name="设置" compact={compact} header={header}>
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
      header={header}
      compact={compact}
      onSettings={() => navigate(base + "/settings")}
    >
      {agent && showChat && (
        <div className="directory-group">
          <SidebarRow
            label="对话"
            icon={IconMessageCircle}
            compact={compact}
            current={path === base || webPlaceOpen}
            onClick={() => navigate(base)}
          />
          {!compact && hasWebChildren && webRooms.filter(room => chatMatches || roomMatches(room)).map(room => (
            <SidebarRow sub key={room.path} label={room.name} onClick={() => navigate(room.path)} />
          ))}
          {!compact && !term && showAllWeb && (
            <SidebarRow sub muted label={webTotal == null ? "全部会话 ›" : `全部 ${webTotal} 个会话 ›`}
              onClick={() => openDirectory("web")} />
          )}
        </div>
      )}
      {agent && (!term || filteredWorks.length > 0) && (
        <div className="directory-group">
          <SidebarRow
            label="全部工作"
            icon={IconFolder}
            compact={compact}
            current={path === base + "/works"}
            onClick={() => navigate(base + "/works")}
            hint={!!waitingCount ? badgeLabel : undefined}
            end={
              !!waitingCount && (
                <span className="nav-count" data-nav-count aria-hidden="true">{waitingCount}</span>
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
      {channels.filter((c) => c.id === "github").map(renderChannel)}
      {channels.filter((c) => c.id === "webhook").map(renderChannel)}
      {agent && (!term || matches("工作流")) && (
        <SidebarRow
          label="工作流"
          icon={IconGitBranch}
          compact={compact}
          current={path.startsWith(base + "/workflows")}
          onClick={() => navigate(base + "/workflows")}
        />
      )}
      {term && !showChat && !channels.length && !filteredWorks.length && !matches("工作流") && (
        <p className="directory-notice">本页没有匹配项。</p>
      )}
      {!compact && showDirectoryNotices && directory.status && (
        <DirectoryNotice read={directory} />
      )}
    </Sidebar>
  );

  function renderChannel(channel: ReturnType<typeof groupRooms>[number]) {
    const active = channel.rooms.some((room) => room.path === path && path !== base);
    const expanded = !!term || (openGroups[channel.id] ?? (channel.id === "feishu" || active));
    const saved = recentChannels.filter(group =>
      (group.channel.startsWith("feishu_") ? "feishu" : group.channel) === channel.id);
    const exact = saved.length > 0 && saved.every(group => group.total !== null);
    const total = exact ? saved.reduce((sum, group) => sum + (group.total ?? 0), 0) : null;
    const icon = channel.id === "github" ? IconBrandGithub : channel.id === "webhook" ? IconWebhook : IconMessages;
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
          channel.rooms.map((room) => (
            <SidebarRow
              key={room.path}
              sub
              compact={compact}
              label={room.name}
              current={room.path === path && path !== base}
              onClick={() => navigate(room.path)}
            />
          ))}
        {expanded && !compact && !term && saved.length > 0 && total !== 0 && (
          <SidebarRow sub muted
            label={total === null ? "全部会话 ›" : `全部 ${total} 个会话 ›`}
            onClick={() => openDirectory(channel.id)}
          />
        )}
        {!compact && showDirectoryNotices && channel.id === "feishu" && (
          <DirectoryScope read={directory} />
        )}
      </div>
    );
  }
}
