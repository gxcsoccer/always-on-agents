import { expect, it } from "vitest";
import { traceTimeline } from "../apps/console/src/components/traceTimeline";

function span(id: string, start: number, duration: number) {
  return { id, traceId: id, name: "brain.work.report", start, duration, state: "ok" };
}
it("places independent and overlapping spans on their actual shared clock", () => {
  const input = [span("last", 1200, 50), span("wide", 1000, 100), span("overlap", 1050, 0)];
  const layout = traceTimeline(input)!;
  expect([layout.start, layout.end]).toEqual([1000, 1250]);
  expect(layout.rows.map(({ span, left, width }) => [span.id, left, width])).toEqual([
    ["wide", 0, 40],
    ["overlap", 20, 0],
    ["last", 80, 20],
  ]);
  expect(input[0].id).toBe("last");
});
it("keeps an instantaneous measurement at zero and handles an empty history", () => {
  expect(traceTimeline([])).toBeNull();
  expect(traceTimeline([span("instant", 80, 0)])?.rows[0]).toMatchObject({ left: 0, width: 0 });
});
