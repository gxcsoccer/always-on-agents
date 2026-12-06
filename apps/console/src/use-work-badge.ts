import { useEffect, useRef, useState } from "react";
import { useMissingWorkCapability } from "./use-missing-work-capability";
import { api, ApiError, retryDeadline } from "./api";

import type { Badge as WorkBadge } from "../../../src/channel-directory-types";
type BadgeRead = { key: string; data?: WorkBadge; unavailable?: boolean };

export function useWorkBadge(agent: string | undefined, viewer: string | undefined, expired: () => void, active = true): BadgeRead | undefined {
  const key = JSON.stringify([agent, viewer]);
  const nextRead = useRef<{ key: string; at: number }>(undefined);
  const { missing, markMissing } = useMissingWorkCapability(viewer, agent);
  const [result, setResult] = useState<BadgeRead>();
  useEffect(() => {
    if (!agent || !viewer) {
      nextRead.current = undefined;
      setResult(undefined);
      return;
    }
    if (!active || missing) return;
    const endpoint = "agents/" + encodeURIComponent(agent) + "/works/badge";
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let next = nextRead.current?.key === key ? nextRead.current.at : 0;
    function schedule() {
      // Long HTTP-date backoffs can exceed the browser's signed 32-bit timer limit.
      timer = setTimeout(read, Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    }
    async function read() {
      clearTimeout(timer);
      if (document.hidden || reading || controller.signal.aborted) return;
      if (Date.now() < next) {
        schedule();
        return;
      }
      reading = true;
      let retryAt = 0;
      try {
        const data = await api<WorkBadge>(endpoint, undefined, controller.signal);
        if (controller.signal.aborted) return;
        setResult({ key, data });
      } catch (e) {
        if (controller.signal.aborted) return;
        const status = e instanceof ApiError ? e.status : undefined;
        if (e instanceof ApiError) {
          retryAt = Math.max(e.retryAt ?? 0, retryDeadline(e.retryAfterHeader?.trim()) ?? 0);
        }
        if (status === 401 || status === 403 || status === 404) {
          if (status === 404) markMissing();
          setResult({ key });
          if (status === 401) expired();
        } else {
          setResult(previous => ({ key, data: previous?.key === key ? previous.data : undefined }));
        }
      } finally {
        reading = false;
        if (!controller.signal.aborted) {
          next = Math.max(Date.now() + 60_000, retryAt);
          nextRead.current = { key, at: next };
          if (!document.hidden) schedule();
        }
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [agent, viewer, expired, key, active, missing, markMissing]);
  if (active && missing) return { key, unavailable: true };
  return active && result?.key === key ? result : undefined;
}
