export type MemberRole = "owner" | "admin" | "member";
export interface MemberEntry {
  id: string;
  email: string;
  role: MemberRole;
  state: "active" | "pending";
  expires: number | null;
  joinedAt: number | null;
}
export interface MemberDirectory {
  entries: MemberEntry[];
}
export type MemberChange =
  | { action: "invite"; email: string; role: "admin" | "member" }
  | { action: "cancel" | "remove"; id: string }
  | { action: "role"; id: string; role: "admin" | "member" };

export function gmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const address = value.trim().toLowerCase();
  return address.length <= 254 && /^[a-z0-9][a-z0-9.+_-]*@gmail\.com$/.test(address)
    ? address
    : null;
}

export const canManageRole = (role: string | undefined) => role === "owner" || role === "admin";
