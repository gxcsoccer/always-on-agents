import { useEffect, useRef, useState } from "react";
import { api, ApiError } from "./api";

import type { Badge as WorkBadge } from "../../../src/channel-directory-types";
type BadgeRead = { key: string; data?: WorkBadge; unavailable?: boolean };

export function useWorkBadge(agent: string | undefined, viewer: string | undefined, expired: () => void, active = true) {
  const key = JSON.stringify([agent, viewer]);
  const lastRead = useRef<{ key: string; at: number }>(undefined);
  const [result, setResult] = useState<BadgeRead>();
  useEffect(() => {
    if (!agent || !viewer) {
      lastRead.current = undefined;
      setResult(undefined);
      return;
    }
    if (!active) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let next = lastRead.current?.key === key ? lastRead.current.at + 60_000 : 0;
    async function read() {
      clearTimeout(timer);
      if (document.hidden || reading || controller.signal.aborted) return;
      if (Date.now() < next) {
        timer = setTimeout(read, next - Date.now());
        return;
      }
      reading = true;
      try {
        const data = await api<WorkBadge>("agents/" + agent + "/works/badge", undefined, controller.signal);
        if (controller.signal.aborted) return;
        setResult({ key, data });
      } catch (e) {
        if (controller.signal.aborted) return;
        setResult({ key, unavailable: e instanceof ApiError && e.status === 404 });
        if (e instanceof ApiError && e.status === 401) expired();
      } finally {
        reading = false;
        if (!controller.signal.aborted) lastRead.current = { key, at: Date.now() };
        next = Date.now() + 60_000;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(read, 60_000);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [agent, viewer, expired, key, active]);
  return active && result?.key === key ? result : undefined;
}
