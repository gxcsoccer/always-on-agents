import { StatusWord } from "../ui/status";
import { attentionFor, type WorkSummary } from "../work";
export function WorkStatus({
  work,
  variant = "inline",
}: {
  work: Pick<WorkSummary, "state" | "needsMe">;
  variant?: "inline" | "badge";
}) {
  return (
    <span className="work-state" data-variant={variant}>
      <StatusWord level={attentionFor(work)}>{work.state}</StatusWord>
    </span>
  );
}
