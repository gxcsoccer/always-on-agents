const reserved = new Set(["admin", "agents", "worker", "timer", "system"]);

/** Names share a namespace with the host's built-in event sources. */
export function isConnectorName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(value) && !reserved.has(value);
}
