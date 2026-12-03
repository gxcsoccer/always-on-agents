import {
  Activity,
  ArrowLeft,
  ArrowUp,
  Ban,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  ChevronsUpDown,
  Circle,
  CircleQuestionMark,
  CircleX,
  Clock3,
  Cloud,
  CornerUpLeft,
  FileText,
  Flag,
  LayoutGrid,
  Link2Off,
  ListTree,
  LoaderCircle,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  UserRound,
  Users,
  X,
  createLucideIcon,
  type LucideIcon,
} from "lucide-react";

// The folder and receipt paths come from brand/spec/ui-icons.svg on the shared 24-unit grid.
const WorkFolder = createLucideIcon("WorkFolder", [
  ["path", { d: "M3 7h6l2 2h10v10H3z", key: "folder" }],
]);
const Receipt = createLucideIcon("ReceiptCheck", [["path", { d: "m4 12 5 5L20 6", key: "check" }]]);
type IconSize = 14 | 16 | 18 | 24;
export const workbenchIcons = {
  switchWorkspace: { glyph: ChevronsUpDown, size: 14, label: "切换工作台", group: "导航" },
  accountMenu: { glyph: ChevronUp, size: 14, label: "账号菜单", group: "导航" },
  chat: { glyph: MessageSquare, size: 18, label: "对话", group: "导航" },
  works: { glyph: WorkFolder, size: 18, label: "全部工作", group: "导航" },
  settings: { glyph: Settings, size: 18, label: "工作台设置", group: "导航" },
  members: { glyph: Users, size: 18, label: "成员", group: "导航" },
  agents: { glyph: LayoutGrid, size: 16, label: "我的 agent", group: "导航" },
  signOut: { glyph: LogOut, size: 16, label: "退出登录", group: "操作" },
  sidebarOpen: { glyph: PanelLeftOpen, size: 18, label: "打开侧栏", group: "导航" },
  sidebarClose: { glyph: PanelLeftClose, size: 18, label: "收起侧栏", group: "导航" },
  back: { glyph: ArrowLeft, size: 16, label: "返回", group: "操作" },
  close: { glyph: X, size: 16, label: "关闭", group: "操作" },
  previous: { glyph: ChevronLeft, size: 16, label: "上一项", group: "操作" },
  next: { glyph: ChevronRight, size: 16, label: "下一项", group: "操作" },
  disclosure: { glyph: ChevronRight, size: 14, label: "展开详情", group: "操作" },
  send: { glyph: ArrowUp, size: 18, label: "发送", group: "操作" },
  reply: { glyph: CornerUpLeft, size: 14, label: "引用回复", group: "操作" },
  queued: { glyph: Clock3, size: 14, label: "等待", group: "工作状态" },
  running: { glyph: LoaderCircle, size: 14, label: "进行中", group: "工作状态" },
  approval: { glyph: CircleQuestionMark, size: 14, label: "待确认", group: "工作状态" },
  done: { glyph: Receipt, size: 14, label: "完成或回执", group: "工作状态" },
  failed: { glyph: CircleX, size: 14, label: "失败", group: "工作状态" },
  cancelled: { glyph: Ban, size: 14, label: "已取消", group: "工作状态" },
  disconnected: { glyph: Link2Off, size: 14, label: "失去联系", group: "工作状态" },
  unknown: { glyph: Circle, size: 14, label: "其他状态", group: "工作状态" },
  worker: { glyph: Cloud, size: 16, label: "云端执行", group: "工作记录" },
  report: { glyph: FileText, size: 16, label: "工作记录", group: "工作记录" },
  step: { glyph: ListTree, size: 14, label: "步骤", group: "工作记录" },
  event: { glyph: Flag, size: 16, label: "工作事件", group: "工作记录" },
  person: { glyph: UserRound, size: 14, label: "发起人", group: "工作记录" },
  trace: { glyph: Activity, size: 24, label: "执行链路", group: "工作记录" },
} as const satisfies Record<
  string,
  {
    glyph: LucideIcon;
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
  return (
    <Glyph
      className={className}
      data-icon={name}
      size={pixels}
      absoluteStrokeWidth
      strokeWidth={pixels === 14 ? 1.25 : 1.5}
      aria-hidden="true"
      focusable="false"
    />
  );
}
