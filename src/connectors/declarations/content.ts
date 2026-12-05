import type { Json } from "./types";

export type Immutable<T> = T extends object ? { readonly [K in keyof T]: Immutable<T[K]> } : T;

// Snapshot before hashing. Reject values JSON.stringify would silently drop or coerce.
export function snapshot(value: unknown, ancestors = new Set<object>()): Json {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || !value) throw new TypeError("expected JSON data");
  if (ancestors.has(value)) throw new TypeError("cyclic declaration");
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      if (Reflect.ownKeys(value).length !== value.length + 1) throw new TypeError("invalid JSON array");
      const items: Json[] = [];
      for (let i = 0; i < value.length; i++) {
        const field = Object.getOwnPropertyDescriptor(value, String(i));
        if (!field || !("value" in field)) throw new TypeError("invalid JSON array element");
        items.push(snapshot(field.value, ancestors));
      }
      return items;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== null && proto !== Object.prototype) throw new TypeError("expected a plain object");
    const result: Record<string, Json> = Object.create(null);
    const keys = Object.keys(value).sort();
    if (keys.length !== Reflect.ownKeys(value).length) throw new TypeError("non-JSON object key");
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key)!;
      if (!("value" in field) || ["__proto__", "prototype", "constructor"].includes(key))
        throw new TypeError("unsupported JSON property " + key);
      result[key] = snapshot(field.value, ancestors);
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function freeze<T>(value: T): Immutable<T> {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value as Immutable<T>;
}

export async function digest(data: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(snapshot(data)));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
}
