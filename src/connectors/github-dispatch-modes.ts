type ReadMode = "off" | "github-read" | "github-read-shadow";
type WriteMode = "off" | "github-write" | "github-write-shadow";

export function githubDispatchModes(value?: string): { read: ReadMode; write: WriteMode } {
  let read: ReadMode = "off", write: WriteMode = "off";
  if (!value?.trim()) return { read, write };
  for (const entry of value.split(",")) {
    const mode = entry.trim();
    if (mode === "github-read" || mode === "github-read-shadow") {
      if (read !== "off") throw new Error("CONNECTOR_DECLARATIONS specifies GitHub reads more than once");
      read = mode;
    } else if (mode === "github-write" || mode === "github-write-shadow") {
      if (write !== "off") throw new Error("CONNECTOR_DECLARATIONS specifies GitHub writes more than once");
      write = mode;
    } else {
      throw new Error("Unknown mode in CONNECTOR_DECLARATIONS");
    }
  }
  return { read, write };
}
