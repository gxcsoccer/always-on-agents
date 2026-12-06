type Modes = {
  webPublicRead?: true;
  read: "off" | "github-read" | "github-read-shadow";
  write: "off" | "github-write" | "github-write-shadow";
  triggers: "off" | "github-triggers" | "github-triggers-shadow";
};
let reportedInvalid = false;
function invalid(reason: string): Modes {
  if (!reportedInvalid) {
    reportedInvalid = true;
    try { console.error(JSON.stringify({ event: "invalid_connector_declarations", reason, fallback: "native" })); }
    catch { /* Logging must not prevent native dispatch. */ }
  }
  return { read: "off", write: "off", triggers: "off" };
}

export function githubDispatchModes(value?: unknown): Modes {
  const modes: Modes = { read: "off", write: "off", triggers: "off" };
  if (value === undefined) return modes;
  if (typeof value !== "string") return invalid("invalid_type");
  if (!value.trim()) return modes;
  for (const entry of value.split(",")) {
    const mode = entry.trim();
    if (mode === "github-read" || mode === "github-read-shadow") {
      if (modes.read !== "off") return invalid("duplicate_read");
      modes.read = mode;
    } else if (mode === "github-write" || mode === "github-write-shadow") {
      if (modes.write !== "off") return invalid("duplicate_write");
      modes.write = mode;
    } else if (mode === "github-triggers" || mode === "github-triggers-shadow") {
      if (modes.triggers !== "off") return invalid("duplicate_triggers");
      modes.triggers = mode;
    } else if (mode === "github-web-public-read" && !modes.webPublicRead) {
      modes.webPublicRead = true;
    } else return invalid("unknown_entry");
  }
  return modes;
}
