/** Isolate instrumentation from the native action, including errors before an observer
 * returns a promise. Exception messages may contain provider data or credentials. */
export async function shadow(observe: () => void | Promise<void>): Promise<void> {
  try {
    await observe();
  } catch {
    try {
      console.warn(JSON.stringify({ connector_authority: "shadow", error: "observer_failed" }));
    } catch {
      // Reporting the failure is also best effort.
    }
  }
}
