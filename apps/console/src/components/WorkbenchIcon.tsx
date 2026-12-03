import {
  IconActivity,
  IconArrowBackUp,
  IconArrowLeft,
  IconArrowUp,
  IconBan,
  IconChevronLeft,
  IconChevronRight,
  IconChevronUp,
  IconCircle,
  IconCircleX,
  IconClock,
  IconCloud,
  IconFileText,
  IconFlag,
  IconHelpCircle,
  IconLayoutGrid,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconListTree,
  IconLoader2,
  IconLogout,
  IconMessageCircle,
  IconSelector,
  IconSettings,
  IconUnlink,
  IconUser,
  IconUsers,
  IconX,
  createReactComponent,
  type TablerIcon,
} from "@tabler/icons-react";

// The folder and receipt paths come from brand/spec/ui-icons.svg on the shared 24-unit grid.
const WorkFolder = createReactComponent("outline", "aoa-work-folder", "WorkFolder", [
  ["path", { d: "M3 7h6l2 2h10v10H3z", key: "folder" }],
]);
const Receipt = createReactComponent("outline", "aoa-receipt", "ReceiptCheck", [
  ["path", { d: "m4 12 5 5L20 6", key: "check" }],
]);
type IconSize = 14 | 16 | 18 | 24;
export const workbenchIcons = {
  switchWorkspace: { glyph: IconSelector, size: 14, label: "切换工作台", group: "导航" },
  accountMenu: { glyph: IconChevronUp, size: 14, label: "账号菜单", group: "导航" },
  chat: { glyph: IconMessageCircle, size: 18, label: "对话", group: "导航" },
  works: { glyph: WorkFolder, size: 18, label: "全部工作", group: "导航" },
  settings: { glyph: IconSettings, size: 18, label: "工作台设置", group: "导航" },
  members: { glyph: IconUsers, size: 18, label: "成员", group: "导航" },
  agents: { glyph: IconLayoutGrid, size: 16, label: "我的 agent", group: "导航" },
  signOut: { glyph: IconLogout, size: 16, label: "退出登录", group: "操作" },
  sidebarOpen: { glyph: IconLayoutSidebarLeftExpand, size: 18, label: "打开侧栏", group: "导航" },
  sidebarClose: {
    glyph: IconLayoutSidebarLeftCollapse,
    size: 18,
    label: "收起侧栏",
    group: "导航",
  },
  back: { glyph: IconArrowLeft, size: 16, label: "返回", group: "操作" },
  close: { glyph: IconX, size: 16, label: "关闭", group: "操作" },
  previous: { glyph: IconChevronLeft, size: 16, label: "上一项", group: "操作" },
  next: { glyph: IconChevronRight, size: 16, label: "下一项", group: "操作" },
  disclosure: { glyph: IconChevronRight, size: 14, label: "展开详情", group: "操作" },
  send: { glyph: IconArrowUp, size: 18, label: "发送", group: "操作" },
  reply: { glyph: IconArrowBackUp, size: 14, label: "引用回复", group: "操作" },
  queued: { glyph: IconClock, size: 14, label: "等待", group: "工作状态" },
  running: { glyph: IconLoader2, size: 14, label: "进行中", group: "工作状态" },
  approval: { glyph: IconHelpCircle, size: 14, label: "待确认", group: "工作状态" },
  done: { glyph: Receipt, size: 14, label: "完成或回执", group: "工作状态" },
  failed: { glyph: IconCircleX, size: 14, label: "失败", group: "工作状态" },
  cancelled: { glyph: IconBan, size: 14, label: "已取消", group: "工作状态" },
  disconnected: { glyph: IconUnlink, size: 14, label: "失去联系", group: "工作状态" },
  unknown: { glyph: IconCircle, size: 14, label: "其他状态", group: "工作状态" },
  worker: { glyph: IconCloud, size: 16, label: "云端执行", group: "工作记录" },
  report: { glyph: IconFileText, size: 16, label: "工作记录", group: "工作记录" },
  step: { glyph: IconListTree, size: 14, label: "步骤", group: "工作记录" },
  event: { glyph: IconFlag, size: 16, label: "工作事件", group: "工作记录" },
  person: { glyph: IconUser, size: 14, label: "发起人", group: "工作记录" },
  trace: { glyph: IconActivity, size: 24, label: "执行链路", group: "工作记录" },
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
  const { glyph: Glyph, size: defaultSize } = workbenchIcons[name];
  const pixels = size ?? defaultSize;
  // Keep the rendered line weight consistent on Tabler’s 24-unit grid.
  const stroke = ((pixels === 14 ? 1.25 : 1.5) * 24) / pixels;
  return (
    <Glyph
      className={className}
      data-icon={name}
      size={pixels}
      stroke={stroke}
      aria-hidden="true"
      focusable="false"
    />
  );
}
