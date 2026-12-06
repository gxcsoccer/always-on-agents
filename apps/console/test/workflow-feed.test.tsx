import { afterEach, expect, it, vi } from "vitest";
import type { TimerDetail } from "../../../src/workflow-types";
import {
  readWorkflowDetail,
  readWorkflowPage,
  repositoryConfirmation,
  workflowAttention,
  workflowDetailRef,
  type WorkflowPage,
} from "../src/workflow-feed";

const timer: TimerDetail = {
  kind: "timer",
  id: "daily",
  detailRef: "a".repeat(64),
  name: "每日发布巡检",
  status: "active",
  schedule: { nextDueAt: 900_000, repeatEverySeconds: 86_400 },
  isSetter: false,
  setter: null,
  lastRun: null,
  etag: "visible-revision",
  read: {
    state: "all_paused",
    totalCount: 1,
    pausedCount: 1,
    firstPausedAt: 100,
    notice: "delivered",
    incomplete: true,
    repositories: [
      {
        repo: "acme/click",
        state: "paused",
        reason: "awaiting_confirmation",
        firstPausedAt: 100,
        notice: "delivered",
        resumeVia: "original_entry",
        can: { resume: false },
        resume: null,
      },
    ],
  },
};

const freshSignal = () => new AbortController().signal;
function servePages(pages: WorkflowPage[]) {
  const http = vi.fn<typeof fetch>();
  for (const page of pages) http.mockResolvedValueOnce(Response.json(page));
  vi.stubGlobal("fetch", http);
  return http;
}
afterEach(() => vi.unstubAllGlobals());

it("continues through empty pages, retaining uncertainty and the next unconsumed cursor", async () => {
  const http = servePages([
    { items: [], nextCursor: "next+1", incomplete: true },
    { items: [], nextCursor: "next/2" },
    { items: [timer], nextCursor: "next3" },
  ]);
  const page = await readWorkflowPage("acme", null, freshSignal());
  expect(page).toEqual({ items: [timer], incomplete: true, nextCursor: "next3" });
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/acme/workflows",
    "/v1/web/agents/acme/workflows?cursor=next%2B1",
    "/v1/web/agents/acme/workflows?cursor=next%2F2",
  ]);
});
it.each([{}, { incomplete: true as const }])(
  "preserves the terminal empty result %o",
  async (flags) => {
    const page = { items: [], ...flags };
    const http = servePages([page]);
    expect(await readWorkflowPage("acme", "last", freshSignal())).toEqual(page);
    expect(http).toHaveBeenCalledTimes(1);
  },
);
it("stops on a repeated empty-page cursor or cancellation", async () => {
  const http = servePages([{ items: [], nextCursor: "last" }]);
  await expect(readWorkflowPage("acme", "last", freshSignal())).rejects.toThrow("分页");
  await expect(readWorkflowPage("acme", null, AbortSignal.abort())).rejects.toThrow();
  expect(http).toHaveBeenCalledTimes(1);
});
it("reads an off-page timer directly with its scoped ref and preserves the visible snapshot", async () => {
  const http = vi.fn<typeof fetch>().mockResolvedValue(Response.json(timer));
  vi.stubGlobal("fetch", http);
  const ref = workflowDetailRef(timer);
  const detail = await readWorkflowDetail("acme", ref, freshSignal());
  expect(http.mock.calls.map(([url]) => url)).toEqual([
    "/v1/web/agents/acme/workflows/" + timer.detailRef,
  ]);
  expect(detail).toEqual(timer);
});
it("uses the list attention hint directly, including a missing hint and explicit null", () => {
  expect(workflowAttention({ ...timer, isSetter: true })).toBe("other");
  expect(workflowAttention({ ...timer, attention: null })).toBeNull();
  expect(workflowAttention({ ...timer, attention: "other" })).toBe("other");
  expect(workflowAttention({ ...timer, attention: "viewer" })).toBe("viewer");
});
it("keeps original-chat confirmation distinct from a native setter's permitted action", () => {
  const row = timer.read.repositories[0];
  expect(repositoryConfirmation(row)).toEqual({ via: "original_entry" });
  const facts = { itemRef: "b".repeat(64), basis: "public" as const, repoId: 91 };
  const native = { ...row, resumeVia: undefined, can: { resume: true }, resume: facts };
  expect(repositoryConfirmation(native)).toEqual({ via: "current_entry", facts });
  expect(repositoryConfirmation({ ...native, can: { resume: false } })).toBeNull();
  expect(repositoryConfirmation({ ...native, resume: null })).toBeNull();
});
