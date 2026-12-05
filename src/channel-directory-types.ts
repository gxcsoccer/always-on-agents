import type { RunOutcome, RunReference } from "./run-panel";
import type { WorkflowItem } from "./workflow-types";

/** The pilot notice is independent of the viewer's membership or number of groups. */
export const largeGroupNotice = "部分大群暂不在这里显示";
export type Place = {
  id: string;
  channel: "feishu_group" | "feishu_dm" | "github" | "webhook" | "web";
  name: string;
};
export type DirectoryPerson = { name: string; ref?: string };
export type BindingSummary = Readonly<{
  kind: "timer" | "workflow";
  id: string;
  name: string;
  place: Place;
  setter: DirectoryPerson | null;
  standing: "active" | "paused" | "stopped";
  pauseReason?: WorkflowItem["pauseReason"];
  budget?: { dailyTokens: number; usedToday: number };
  lastRun: { run: RunReference | null; outcome: RunOutcome; at: number } | null;
}>;
export type Page<T> = {
  items: T[];
  nextCursor: string | null;
  incomplete?: true;
};
