import { Tooltip } from "../ui/controls";
import { type ReactNode, useState } from "react";
import { WorkspaceSearch } from "./WorkspaceSearch";
import { DropdownMenu } from "radix-ui";
import {
  IconChevronDown,
  IconChevronRight,
  IconFolder,
  IconMessageCircle,
  IconWebhook,
  IconGitBranch,
  IconArrowLeft,
  IconBrandGithub,
  IconLock,
  IconSettings,
  IconUsers,
  IconUser,
  IconMessages,
} from "../ui/icons";
import { Glyph, Sidebar, SidebarRow } from "../ui";
import { WorkbenchIcon } from "./WorkbenchIcon";
import workspaceMark from "../../../../brand/logo/aoa-mark-mono.svg";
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
import type { WorkCapability } from "../use-missing-work-capability";
import type { WorkSummary } from "../work";
import type { SidebarWork } from "../WorksList";
import { DirectoryNotice, DirectoryScope, type DirectoryRead } from "../PlaceDirectory";

const ignoreExpiry = () => {};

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
  activeHref,
  waitingCount,
  works,
  sidebarWorks,
  directory,
  recentChannels = [],
  activeChannel,
  localBadge,
  showDirectoryNotices = true,
  openDirectory,
  toggle,
  onLogout,
  loggingOut = false,
  searchOpen,
  onSearchOpenChange,
  searchReadStatus,
  workDirectory,
  expired = ignoreExpiry,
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
  activeHref?: string;
  waitingCount: number | "100+";
  localBadge?: boolean;
  works: WorkSummary[];
  sidebarWorks?: SidebarWork[];
  directory: DirectoryRead;
  recentChannels?: RecentPlaces["channels"];
  activeChannel?: string;
  showDirectoryNotices?: boolean;
  openDirectory: (channel: string) => void;
  toggle?: ReactNode;
  onLogout?: () => void;
  loggingOut?: boolean;
  searchOpen?: boolean;
  searchReadStatus?: string;
  workDirectory?: WorkCapability;
  expired?: () => void;
  onSearchOpenChange?: (open: boolean) => void;
  expand: () => void;
  navigate: (path: string) => void;
}) {
  const base = agent ? "/a/" + agent.id : "";
  const managing = area === "settings";
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const badgeLabel = (localBadge ? "当前网页私聊有 " : "有 ") + waitingCount + " 件待你处理";
  const webRooms = rooms.filter(room => room.channel === "web");
  const webTotal = recentChannels.find(group => group.channel === "web")?.total;
  const hasWebChildren = (webTotal ?? webRooms.length) > 1;
  const showAllWeb = hasWebChildren && (webTotal == null || webTotal > webRooms.length);
  const channels = groupRooms(rooms.filter(room => room.channel !== "web"));
  for (const group of recentChannels) {
    if (group.channel === "web") continue;
    const id = group.channel.startsWith("feishu_") ? "feishu" : group.channel;
    const name = workspaceChannelName(agent, id);
    if (group.total !== 0 && !channels.some(ch => ch.id === id)) {
      channels.push({ id, name, rooms: [] });
    }
  }
  // A deep-linked room can be outside the recent page. Its verified channel still has a rail destination.
  if (activeChannel && activeChannel !== "web" && !channels.some(group => group.id === activeChannel)) {
    const name = workspaceChannelName(agent, activeChannel);
    channels.push({ id: activeChannel, name, rooms: [] });
  }
  const pickerLabel = "切换工作台，" + (agent?.name ?? "我的 agent");
  const picker = viewer.agents.length > 0 && (
    <div className="side-top">
      <DropdownMenu.Root>
        {compact ? (
          <Tooltip side="right" label={pickerLabel}>
            <DropdownMenu.Trigger aria-describedby={undefined} className="aoa-action menu-trigger workspace-picker" aria-label={pickerLabel}>
              <span className="workspace-badge"><img className="brand-mark" src={workspaceMark} alt="" /></span>
            </DropdownMenu.Trigger>
          </Tooltip>
        ) : (
          <DropdownMenu.Trigger className="aoa-action menu-trigger workspace-picker" aria-label={pickerLabel}>
            <span className="workspace-badge"><img className="brand-mark" src={workspaceMark} alt="" /></span>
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
                <span className="workspace-badge"><img className="brand-mark" src={workspaceMark} alt="" /></span>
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
  const search = agent && (
    <WorkspaceSearch key={JSON.stringify([viewer.email, agent.id])} workDirectory={workDirectory} agent={agent} viewer={viewer.email} rooms={rooms} works={works} compact={compact}
      showTrigger={!managing} open={searchOpen} change={onSearchOpenChange} readStatus={searchReadStatus} expired={expired} navigate={navigate} />
  );
  const header = (
    <>
      {picker}
      {toggle}
    </>
  );
  const accountInitial = (viewer.email.trim()[0] ?? "U").toUpperCase();
  const accountLabel = "账号与设置，" + viewer.email;
  const onAuthorizations = Boolean(agent && path.startsWith(base + "/settings/authorizations"));
  const accountFooter = (
    <DropdownMenu.Root>
      {compact ? (
        <Tooltip side="right" label={viewer.email + " · 设置与账号"}>
          <DropdownMenu.Trigger aria-describedby={undefined} className="aoa-action menu-trigger account-trigger" aria-label={accountLabel}>
            <span className="account-avatar" aria-hidden="true">{accountInitial}</span>
          </DropdownMenu.Trigger>
        </Tooltip>
      ) : (
        <DropdownMenu.Trigger className="aoa-action menu-trigger account-trigger" aria-label={accountLabel}>
          <span className="account-avatar" aria-hidden="true">{accountInitial}</span>
          <span>{viewer.email}</span>
          <WorkbenchIcon name="accountMenu" />
        </DropdownMenu.Trigger>
      )}
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="menu identity-menu account-menu"
          aria-label="账号与设置"
          side={compact ? "right" : "top"}
          align={compact ? "end" : "start"}
          sideOffset={6}
          collisionPadding={8}
        >
          <div className="menu-account-head">{viewer.email}</div>
          <DropdownMenu.Separator className="menu-separator" />
          <DropdownMenu.Item
            aria-current={managing && !onAuthorizations ? "true" : undefined}
            onSelect={() => navigate(base ? base + "/settings" : "/settings")}
          >
            <Glyph icon={IconSettings} />
            <span>设置</span>
          </DropdownMenu.Item>
          {agent && (
            <DropdownMenu.Item
              aria-current={onAuthorizations ? "true" : undefined}
              onSelect={() => navigate(base + "/settings/authorizations")}
            >
              <Glyph icon={IconLock} />
              <span>我的授权</span>
            </DropdownMenu.Item>
          )}
          {onLogout && (
            <>
              <DropdownMenu.Separator className="menu-separator" />
              <DropdownMenu.Item disabled={loggingOut} onSelect={() => onLogout()}>
                <WorkbenchIcon name="signOut" />
                <span>{loggingOut ? "正在退出…" : "退出登录"}</span>
              </DropdownMenu.Item>
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
  if (managing) {
    return (
      <Sidebar name="设置" compact={compact} header={header} footerEnd={accountFooter}>
        {search}
        <SidebarRow label="回到工作" icon={IconArrowLeft} compact={compact} onClick={() => navigate(returnAddress)} />
        {agent && (
          <div className="settings-channels">
            {!compact && <p className="settings-group-label">工作台</p>}
            <SidebarRow
              label="概览"
              icon={IconSettings}
              compact={compact}
              current={path === base + "/settings"}
              onClick={() => navigate(base + "/settings")}
            />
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
            {canManageAgent(agent) && (
              <SidebarRow
                label="成员"
                icon={IconUsers}
                compact={compact}
                current={membersPage}
                onClick={() => navigate(base + "/settings/members")}
              />
            )}
          </div>
        )}
        <div className="settings-channels">
          {!compact && <p className="settings-group-label">个人</p>}
          {agent && (
            <SidebarRow
              label="我的授权"
              icon={IconLock}
              compact={compact}
              current={path.startsWith(base + "/settings/authorizations")}
              onClick={() => navigate(base + "/settings/authorizations")}
            />
          )}
          <SidebarRow
            label="账号"
            icon={IconUser}
            compact={compact}
            current={path === base + "/settings/account" || !agent}
            onClick={() => navigate(base ? base + "/settings/account" : "/settings")}
          />
        </div>
      </Sidebar>
    );
  }
  return (
    <Sidebar
      name={agent?.name ?? "工作台"}
      header={header}
      subheader={!compact && search}
      footerEnd={accountFooter}
      compact={compact}
    >
      {compact && search}
      {agent && (
        <div className="directory-group">
          <SidebarRow
            label="对话"
            icon={IconMessageCircle}
            compact={compact}
            current={path === base || activeChannel === "web"}
            onClick={() => navigate(base)}
          />
          {!compact && hasWebChildren && webRooms.map(room => (
            <SidebarRow sub key={room.path} label={room.name} onClick={() => navigate(room.path)} />
          ))}
          {!compact && showAllWeb && (
            <SidebarRow sub muted label={webTotal == null ? "全部会话 ›" : `全部 ${webTotal} 个会话 ›`}
              onClick={() => openDirectory("web")} />
          )}
        </div>
      )}
      {agent && (() => {
        const shortcuts: SidebarWork[] = sidebarWorks ?? [...works]
          .sort((a, b) => Number(b.needsMe) - Number(a.needsMe))
          .slice(0, 3)
          .map((work) => ({
            id: work.id,
            title: work.title,
            href: base + "/works/" + encodeURIComponent(work.id),
            needsMe: work.needsMe,
          }));
        const isShortcutCurrent = (href: string) =>
          href.includes("?") ? activeHref === href : path === href;
        const shortcutActive = shortcuts.some((work) => isShortcutCurrent(work.href));
        return (
          <div className="directory-group">
            <SidebarRow
              label="全部工作"
              icon={IconFolder}
              compact={compact}
              current={path === base + "/works" && !shortcutActive}
              onClick={() => navigate(base + "/works")}
              hint={!!waitingCount ? badgeLabel : undefined}
              end={
                !!waitingCount && (
                  <Tooltip side="right" disabled={compact} label={badgeLabel}>
                    <span className="aoa-badge aoa-badge--needs" data-nav-count aria-hidden="true">
                      {waitingCount}
                    </span>
                  </Tooltip>
                )
              }
            />
            {shortcuts.map((work) => (
              <SidebarRow
                sub
                compact={compact}
                key={work.id}
                dot={work.needsMe}
                label={work.title}
                description={work.needsMe ? work.title + " · 待你处理" : undefined}
                current={isShortcutCurrent(work.href)}
                onClick={() => navigate(work.href)}
              />
            ))}
          </div>
        );
      })()}
      {channels.filter((c) => c.id === "feishu").map(renderChannel)}
      {!compact &&
        showDirectoryNotices &&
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
      {agent && (
        <SidebarRow
          label="工作流"
          icon={IconGitBranch}
          compact={compact}
          current={path.startsWith(base + "/workflows")}
          onClick={() => navigate(base + "/workflows")}
        />
      )}
      {!compact && showDirectoryNotices && directory.status && (
        <DirectoryNotice read={directory} />
      )}
    </Sidebar>
  );

  function renderChannel(channel: ReturnType<typeof groupRooms>[number]) {
    const selectedChild = channel.rooms.some((room) => room.path === path && path !== base);
    const active = selectedChild || channel.id === activeChannel;
    const expanded = openGroups[channel.id] ?? (channel.id === "feishu" || active);
    const saved = recentChannels.filter(group =>
      (group.channel.startsWith("feishu_") ? "feishu" : group.channel) === channel.id);
    const exact = saved.length > 0 && saved.every(group => group.total !== null);
    const total = exact ? saved.reduce((sum, group) => sum + (group.total ?? 0), 0) : null;
    const icon = channel.id === "github" ? IconBrandGithub : channel.id === "webhook" ? IconWebhook : IconMessages;
    const unit = channel.id === "github" ? "仓库" : channel.id === "webhook" ? "来源" : "会话";
    return (
      <div className="directory-group" key={channel.id}>
        <SidebarRow
          label={channel.name}
          icon={icon}
          compact={compact}
          current={active && (compact || !expanded || !selectedChild)}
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
        {expanded && !compact && saved.length > 0 && total !== 0 && (
          <SidebarRow sub muted
            label={total === null ? `全部${unit} ›` : `全部 ${total} 个${unit} ›`}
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
