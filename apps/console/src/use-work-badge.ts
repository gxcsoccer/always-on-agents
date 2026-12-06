import { useEffect, useState } from "react";
import { api, ApiError } from "./api";

import type { Badge as WorkBadge } from "../../../src/channel-directory-types";
type BadgeRead = { key: string; data?: WorkBadge; unavailable?: boolean };

export function useWorkBadge(agent: string | undefined, viewer: string | undefined, expired: () => void) {
  const key = JSON.stringify([agent, viewer]);
  const [result, setResult] = useState<BadgeRead>();
  useEffect(() => {
    if (!agent || !viewer) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let next = 0;
    let pendingSince: number | undefined;
    async function read() {
      clearTimeout(timer);
      if (document.hidden || reading || controller.signal.aborted) return;
      if (Date.now() < next) {
        timer = setTimeout(read, next - Date.now());
        return;
      }
      reading = true;
      let delay = 60_000;
      try {
        const data = await api<WorkBadge>("agents/" + agent + "/works/badge", undefined, controller.signal);
        if (controller.signal.aborted) return;
        setResult({ key, data });
        if ("pending" in data) {
          pendingSince ??= Date.now();
          if (Date.now() - pendingSince < 60_000) delay = 10_000;
          else pendingSince = undefined;
        } else pendingSince = undefined;
      } catch (e) {
        if (controller.signal.aborted) return;
        setResult({ key, unavailable: e instanceof ApiError && e.status === 404 });
        if (e instanceof ApiError && e.status === 401) expired();
      } finally {
        reading = false;
        next = Date.now() + delay;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(read, delay);
      }
    }
    void read();
    document.addEventListener("visibilitychange", read);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", read);
    };
  }, [agent, viewer, expired, key]);
  return result?.key === key ? result : undefined;
}
