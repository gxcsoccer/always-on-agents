// Both the list page and the sidebar display eight works at a time.
export const WORK_PAGE_SIZE = 8;
export function workOrder<T extends { needsMe: boolean; updatedAt: number; id: string }>(
  rows: T[],
) {
  return [...rows].sort(
    (a, b) =>
      Number(b.needsMe) - Number(a.needsMe) ||
      b.updatedAt - a.updatedAt ||
      a.id.localeCompare(b.id),
  );
}
