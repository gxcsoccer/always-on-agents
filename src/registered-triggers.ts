import { declarationBundles } from "./agent.config";
import type { Trigger } from "./connectors/declarations";

// Read the static registration only inside a shadow invocation. Importing a declaration creates no subscriptions.
export function registeredTrigger(connector: string, key: string): Trigger {
  const registration = declarationBundles.find(r => r.bundle.connector === connector);
  const declaration = registration?.bundle.declarations.find(d => d.kind === "trigger" && d.key === key);
  if (declaration?.kind !== "trigger") throw Error("missing trigger declaration");
  return declaration;
}

// Legacy timers predate declaration keys. Only a unique schedule for the original reader can describe that record.
export function registeredProbe(connector: string, readTool: string | undefined) {
  const registration = declarationBundles.find(r => r.bundle.connector === connector);
  const matches = registration?.bundle.declarations.filter(d => d.kind === "trigger" && d.source === "schedule" &&
    d.cadence === "recurring" && d.changeProbe && d.changeProbe.readTool === readTool);
  if (matches?.length !== 1 || matches[0].kind !== "trigger") throw Error("unresolved legacy probe");
  return matches[0];
}
