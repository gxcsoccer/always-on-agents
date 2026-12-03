import type { WorkSummary } from "../work";
import { WorkbenchIcon, type WorkbenchIconName } from "./WorkbenchIcon";

const stateIcons: Record<string, WorkbenchIconName> = {
  排队中: "queued",
  正在启动: "running",
  等待启动回执: "queued",
  进行中: "running",
  待确认: "approval",
  已完成: "done",
  失败: "failed",
  已取消: "cancelled",
  失去联系: "disconnected",
};

export function WorkStatusIcon({ work }: { work: Pick<WorkSummary, "state" | "needsMe"> }) {
  return (
    <WorkbenchIcon
      name={work.needsMe ? "approval" : (stateIcons[work.state] ?? "unknown")}
      className={work.needsMe ? "attention" : undefined}
    />
  );
}

export function WorkStatus({
  work,
  variant = "inline",
}: {
  work: Pick<WorkSummary, "state" | "needsMe">;
  variant?: "inline" | "badge";
}) {
  return (
    <span
      className="work-state"
      data-state={work.state}
      data-variant={variant}
      data-attention={work.needsMe}
    >
      <WorkStatusIcon work={work} />
      {work.state}
    </span>
  );
}
