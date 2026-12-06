import { useCallback, useEffect, useState } from "react";

// The application keeps each reader mounted across routes. Forget its probes on
// account changes, but remember each workspace while this viewer is signed in.
export type WorkCapability = { missing: boolean; markMissing: () => void };

export function useMissingWorkCapability(viewer: string | undefined, agent: string | undefined): WorkCapability {
  const [cache, setCache] = useState(() => ({ viewer, agents: [] as string[] }));
  useEffect(() => {
    setCache(previous => previous.viewer === viewer ? previous : { viewer, agents: [] });
  }, [viewer]);
  const markMissing = useCallback(() => {
    if (!agent || !viewer) return;
    setCache(previous => previous.viewer !== viewer || previous.agents.includes(agent)
      ? previous : { viewer, agents: [...previous.agents, agent] });
  }, [viewer, agent]);
  return { missing: !!agent && cache.viewer === viewer && cache.agents.includes(agent), markMissing };
}
