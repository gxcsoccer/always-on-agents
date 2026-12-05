/** Full lowercase Git object names. A zero object name is valid only as a ref creation/deletion sentinel. */
export function isGitObjectId(value: unknown, width?: number): value is string {
  return typeof value === "string" && (value.length === 40 || value.length === 64) &&
    (width === undefined || value.length === width) && /^[0-9a-f]+$/.test(value);
}

export function isZeroObjectId(value: unknown): boolean {
  return value === "0".repeat(40) || value === "0".repeat(64);
}

export function isCommitId(value: unknown, width?: number): value is string {
  return isGitObjectId(value, width) && !isZeroObjectId(value);
}

/** GitHub CI readback historically accepts uppercase hex. Store and compare only its canonical spelling. */
export function readCiObjectId(value: unknown, width?: number): string | undefined {
  const id = typeof value === "string" ? value.toLowerCase() : undefined;
  return isCommitId(id, width) ? id : undefined;
}
