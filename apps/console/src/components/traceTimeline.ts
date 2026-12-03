import type { TraceSpan } from "../work";

// Independent traces share a wall-clock axis. Adding their durations would hide idle time and double-count overlap.
export function traceTimeline(spans: TraceSpan[]) {
  if (!spans.length) return null;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  const start = ordered[0].start;
  const end = Math.max(...ordered.map((span) => span.start + span.duration));
  const range = Math.max(1, end - start);
  return {
    start,
    end,
    rows: ordered.map((span) => ({
      span,
      left: (100 * (span.start - start)) / range,
      width: (100 * span.duration) / range,
    })),
  };
}
