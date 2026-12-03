import { Check, Circle, CircleAlert, CircleDot, CircleSlash } from "lucide-react";
import type { WorkSummary } from "../work";

export function WorkStatusIcon({ work }: { work: Pick<WorkSummary, "state" | "needsMe"> }) {
  if (work.needsMe) return <CircleDot size={13} className="attention" aria-hidden="true" />;
  if (work.state === "已完成") return <Check size={13} aria-hidden="true" />;
  if (work.state === "已取消") return <CircleSlash size={13} aria-hidden="true" />;
  if (work.state === "失败" || work.state === "失去联系")
    return <CircleAlert size={13} aria-hidden="true" />;
  return <Circle size={12} aria-hidden="true" />;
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
