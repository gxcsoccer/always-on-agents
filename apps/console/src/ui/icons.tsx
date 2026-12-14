import {
  IconActivity,
  IconArrowBackUp,
  IconArrowLeft,
  IconArrowUp,
  IconBan,
  IconCheck,
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconCircle,
  IconCircleX,
  IconClock,
  IconCloud,
  IconFileText,
  IconFlag,
  IconFolder,
  IconHelpCircle,
  IconLayoutGrid,
  IconLayoutSidebar,
  IconListTree,
  IconLoader2,
  IconLogout,
  IconMessageCircle,
  IconSettings,
  IconUnlink,
  IconUser,
  IconUsers,
  IconX,
  type TablerIcon,
} from "@tabler/icons-react";

type IconSize = 14 | 16;
export const workbenchIcons = {
  switchWorkspace: { glyph: IconChevronDown, size: 14, label: "切换工作台", group: "导航" },
  accountMenu: { glyph: IconChevronUp, size: 14, label: "账号菜单", group: "导航" },
  chat: { glyph: IconMessageCircle, size: 16, label: "对话", group: "导航" },
  works: { glyph: IconFolder, size: 16, label: "全部工作", group: "导航" },
  settings: { glyph: IconSettings, size: 16, label: "工作台设置", group: "导航" },
  members: { glyph: IconUsers, size: 16, label: "成员", group: "导航" },
  agents: { glyph: IconLayoutGrid, size: 16, label: "我的 agent", group: "导航" },
  signOut: { glyph: IconLogout, size: 16, label: "退出登录", group: "操作" },
  sidebar: { glyph: IconLayoutSidebar, size: 16, label: "侧栏", group: "导航" },
  back: { glyph: IconArrowLeft, size: 16, label: "返回", group: "操作" },
  close: { glyph: IconX, size: 16, label: "关闭", group: "操作" },
  previous: { glyph: IconChevronLeft, size: 16, label: "上一项", group: "操作" },
  next: { glyph: IconChevronRight, size: 16, label: "下一项", group: "操作" },
  disclosure: { glyph: IconChevronRight, size: 14, label: "展开详情", group: "操作" },
  send: { glyph: IconArrowUp, size: 16, label: "发送", group: "操作" },
  reply: { glyph: IconArrowBackUp, size: 14, label: "引用回复", group: "操作" },
  queued: { glyph: IconClock, size: 14, label: "等待", group: "工作状态" },
  running: { glyph: IconLoader2, size: 14, label: "进行中", group: "工作状态" },
  approval: { glyph: IconHelpCircle, size: 14, label: "待确认", group: "工作状态" },
  done: { glyph: IconCheck, size: 14, label: "完成或回执", group: "工作状态" },
  failed: { glyph: IconCircleX, size: 14, label: "失败", group: "工作状态" },
  cancelled: { glyph: IconBan, size: 14, label: "已取消", group: "工作状态" },
  disconnected: { glyph: IconUnlink, size: 14, label: "失去联系", group: "工作状态" },
  unknown: { glyph: IconCircle, size: 14, label: "其他状态", group: "工作状态" },
  worker: { glyph: IconCloud, size: 16, label: "云端执行", group: "工作记录" },
  report: { glyph: IconFileText, size: 16, label: "工作记录", group: "工作记录" },
  step: { glyph: IconListTree, size: 14, label: "步骤", group: "工作记录" },
  event: { glyph: IconFlag, size: 16, label: "工作事件", group: "工作记录" },
  person: { glyph: IconUser, size: 14, label: "发起人", group: "工作记录" },
  trace: { glyph: IconActivity, size: 16, label: "执行链路", group: "工作记录" },
} as const satisfies Record<
  string,
  {
    glyph: TablerIcon;
    size: IconSize;
    label: string;
    group: "导航" | "操作" | "工作状态" | "工作记录";
  }
>;

export type WorkbenchIconName = keyof typeof workbenchIcons;

export function WorkbenchIcon({
  name,
  size,
  className,
}: {
  name: WorkbenchIconName;
  size?: IconSize;
  className?: string;
}) {
  const entry = workbenchIcons[name];
  return <Glyph icon={entry.glyph} inline={(size ?? entry.size) === 14} className={className} name={name} />;
}

export function Glyph({ icon: Icon, inline = false, className = "", name }: {
  icon: TablerIcon;
  inline?: boolean;
  className?: string;
  name?: string;
}) {
  return <Icon className={("aoa-icon " + className).trim()} data-icon={name} aria-hidden="true"
    focusable="false" size={inline ? 14 : 16} stroke={1.3} />;
}

export type { TablerIcon } from "@tabler/icons-react";
export { IconCopy, IconArrowLeft, IconBrandGithub, IconCheck, IconChecklist, IconChevronDown, IconChevronRight, IconDots, IconFileText, IconFilter2, IconFolder, IconGitBranch, IconInfoCircle, IconLayoutSidebar, IconLock, IconMessageCircle, IconMessages, IconPencil, IconPlayerPlay, IconPlus, IconSearch, IconSettings, IconUser, IconUsers, IconWebhook, IconWorld } from "@tabler/icons-react";
