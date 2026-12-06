import { useCallback, useEffect, useState } from "react";

export type WorkCapability = { missing: boolean; markMissing: () => void };
type Endpoint = "badge" | "directory";
type Cache = { viewer?: string; badge: string[]; directory: string[] };

const emptyCache = (viewer?: string): Cache => ({ viewer, badge: [], directory: [] });

// The signed-in application owns both probes. Older servers may implement just
// one endpoint, so a missing badge cannot disable directory reads or vice versa.
export function useMissingWorkCapabilities(viewer: string | undefined, agent: string | undefined) {
  const [cache, setCache] = useState(() => emptyCache(viewer));
  useEffect(() => {
    setCache(previous => previous.viewer === viewer ? previous : emptyCache(viewer));
  }, [viewer]);
  const markMissing = useCallback((endpoint: Endpoint) => {
    if (!agent || !viewer) return;
    setCache(previous => previous.viewer !== viewer || previous[endpoint].includes(agent)
      ? previous : { ...previous, [endpoint]: [...previous[endpoint], agent] });
  }, [viewer, agent]);
  const markBadgeMissing = useCallback(() => markMissing("badge"), [markMissing]);
  const markDirectoryMissing = useCallback(() => markMissing("directory"), [markMissing]);
  const matches = cache.viewer === viewer && !!agent;
  return {
    badge: { missing: matches && cache.badge.includes(agent), markMissing: markBadgeMissing },
    directory: { missing: matches && cache.directory.includes(agent), markMissing: markDirectoryMissing },
  };
}
