import type { RunOutcome, RunReference, WebRunReference } from "./run-panel";
import type { TimerListItem, WorkflowItem } from "./workflow-types";

export type Place = {
  id: string;
  channel: "feishu_group" | "feishu_dm" | "github" | "webhook" | "web";
  name: string;
  groupMessages?: true;
};
export const issueRunOutcomes: ReadonlySet<RunOutcome> = new Set([
  "unknown",
  "execution_error",
  "send_failed",
  "incomplete",
  "delivery_unconfirmed",
]);

export type WorkSummary = {
  requesterName: string | null;
  reason: string | null;
  id: string;
  source: Place["channel"] | "timer";
  place: Place;
  title: string;
  outcome: RunOutcome | null;
  status: "open" | "waiting" | "finished";
  updatedAt: number;
  startedAt: number | null;
  endedAt: number | null;
  needsMe: boolean;
  run: RunReference | null;
};
export type Badge = {count:number} | {atLeast:100} | {pending:true};
export type DirectoryPerson = { name: string; ref?: string };
export type BindingSummary = Readonly<{
  kind: "timer" | "workflow";
  id: string;
  name: string;
  place: Place;
  setter: DirectoryPerson | null;
  detailRef?: string;
  schedule?: TimerListItem["schedule"];
  isSetter?: boolean;
  attention?: TimerListItem["attention"];
  read?: TimerListItem["read"];
  standing: "active" | "paused" | "stopped";
  pauseReason?: WorkflowItem["pauseReason"];
  budget?: { dailyTokens: number; usedToday: number };
  lastRun: { run: RunReference | null; outcome: RunOutcome; at: number } | null;
}>;
export type Page<T> = {
  items: T[];
  nextCursor?: string;
  incomplete?: true;
};

export type GroupMessage = {
  id: string;
  at: number;
  replyTo?: string;
} & (
  | { author: "person"; senderName: string; kind: "message"; text: string | null }
  | { author: "agent"; kind: "message"; text: string | null; run?: WebRunReference | null; triggerLabel?: string }
  | { author: "agent"; kind: "delivery"; state: "unconfirmed" | "failed"; run?: WebRunReference | null }
);

export type MessagesPage = { items: GroupMessage[]; nextCursor?: string };

/** Set from enrollment on every pilot places page, including an empty page. */
export type PlacesPage = Page<Place> & { notices?: ["large_groups_omitted"] };

/** A place-filtered read returns the verified place even when it has no visible bindings. */
export type BindingsPage = Page<BindingSummary> & { place?: Place };

export const placeChannels = [
  "feishu_group",
  "feishu_dm",
  "github",
  "webhook",
  "web",
] as const satisfies readonly Place["channel"][];
export type RecentPlaces = {
  incomplete?: true;
  channels: { channel: Place["channel"]; items: Place[]; total: number | null }[];
  notices: ["large_groups_omitted"];
};
export type PlaceSearch = PlacesPage & { canContinue: boolean };
