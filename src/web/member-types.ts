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
