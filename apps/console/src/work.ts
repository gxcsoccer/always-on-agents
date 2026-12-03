/** A work page is built from evidence the viewer is allowed to see. Optional evidence stays absent. */
export interface WorkSummary {
  id: string;
  title: string;
  state: string;
  author: string;
  place: string;
  worker: string;
  repository?: string;
  updatedAt: number;
  needsMe: boolean;
  message: string | null;
  askMessage: string | null;
  replies: string[];
}

export interface Step {
  id: string;
  label: string;
  text: string;
  at: number;
  actor: string;
  changes?: { path: string; diff: string }[];
  plan?: string[];
  outputs?: string[];
}

export interface WorkDetail extends WorkSummary {
  request: string;
  createdAt?: number;
  canAdd: boolean;
  steps: Step[];
  trace?: { id: string; name: string; start: number; duration: number; state: string }[];
  decision?: {
    id: string;
    question: string;
    options: { id: string; label: string; consequence: string; key: string }[];
  };
}

export function workOrder(rows: WorkSummary[]): WorkSummary[] {
  return [...rows].sort(
    (a, b) =>
      Number(b.needsMe) - Number(a.needsMe) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
}

export function timeOf(at: number) {
  return new Intl.DateTimeFormat("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(at);
}
