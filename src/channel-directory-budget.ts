import { directoryLimits, type DirectoryPilot } from "./channel-directory-config";
import type { MembershipBudget } from "./connectors/feishu-api";

/** Overridable in tests so directory quota pacing exercises the rolling second without wall-clock sleeps. */
export const directoryBudgetClock = {
  now: () => Date.now(),
  wait: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
};

/** All workers and tabs share the tenant registry. Reservation and timestamp insertion are synchronous. */
export class DirectoryQuota {
  constructor(private sql: SqlStorage) {
    sql.exec(`CREATE TABLE IF NOT EXISTS directory_quota(tenant TEXT NOT NULL,seat TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS directory_quota_window ON directory_quota(tenant,kind,at);`);
  }

  start(tenant: string, seat: string, now = directoryBudgetClock.now()) {
    this.sql.exec("DELETE FROM directory_quota WHERE tenant=? AND at<=?", tenant, now - 60_000);
    const row = this.sql
      .exec<{ minute: number; burst: number }>(
        `SELECT count(*) AS minute,count(CASE WHEN at>? THEN 1 END) AS burst
      FROM directory_quota WHERE tenant=? AND seat=? AND kind='start' AND at>?`,
        now - 1000,
        tenant,
        seat,
        now - 60_000,
      )
      .one();
    if (row.minute >= directoryLimits.startsPerSeatMinute || row.burst >= directoryLimits.startsPerSeatSecond) return false;
    this.sql.exec("INSERT INTO directory_quota VALUES(?,?,'start',?)", tenant, seat, now);
    return true;
  }

  physical(
    tenant: string,
    seat: string,
    now = directoryBudgetClock.now(),
    caps: Pick<DirectoryPilot, "callsPerMinute" | "callsPerSecond"> = {},
  ): "deny" | number {
    // The tenant aggregate is conservative even when it has more than one Feishu app.
    const row = this.sql
      .exec<{ total: number; mine: number; burst: number; first: number | null }>(
        `SELECT count(*) AS total,
      count(CASE WHEN seat=? THEN 1 END) AS mine,count(CASE WHEN at>? THEN 1 END) AS burst,
      min(CASE WHEN at>? THEN at END) AS first FROM directory_quota WHERE tenant=? AND kind='call' AND at>?`,
        seat,
        now - 1_000,
        now - 1_000,
        tenant,
        now - 60_000,
      )
      .one();
    if (row.total >= (caps.callsPerMinute ?? directoryLimits.callsPerTenantMinute) || row.mine >= directoryLimits.callsPerSeatMinute) return "deny";
    if (row.burst >= (caps.callsPerSecond ?? directoryLimits.callsPerTenantSecond)) return Math.max(1, row.first! + 1000 - now);
    this.sql.exec("INSERT INTO directory_quota VALUES(?,?,'call',?)", tenant, seat, now);
    return 0;
  }
}

/** One member of a group, as the page's membership check read it. */
export type GroupMember = { id: string; open: boolean; name: string; org: string };

export class PageCallBudget {
  private readCalls = 0;
  private tokenReserved = false;
  exhausted = false;
  constructor(
    private quota: DirectoryQuota,
    private tenant: string,
    private seat: string,
    private caps: Pick<DirectoryPilot, "callsPerMinute" | "callsPerSecond"> = {},
    private maxReads=6,
    private includingToken=false,
  ) {}

  remainingReads() {
    return this.maxReads - this.readCalls - Number(this.includingToken && this.tokenReserved);
  }

  tryOptionalRead(): boolean {
    if (this.exhausted || this.readCalls + Number(this.includingToken && this.tokenReserved) >= this.maxReads) return false;
    if (this.quota.physical(this.tenant, this.seat, directoryBudgetClock.now(), this.caps) !== 0) return false;
    this.readCalls++;
    return true;
  }

  group(): MembershipBudget & { cutoff: boolean; absent: boolean; members?: GroupMember[] } {
    const proof: MembershipBudget & { cutoff: boolean; absent: boolean; members?: GroupMember[] } = {
      cutoff: false,
      absent: false,
      roster: (items) => {
        proof.members = items.flatMap(each => typeof each.member_id === "string" ? [{
          id: each.member_id, open: each.member_id_type === "open_id",
          name: typeof each.name === "string" ? each.name : "", org: typeof each.tenant_key === "string" ? each.tenant_key : "",
        }] : []);
      },
      botAbsent: () => {
        proof.absent = true;
      },
      largeGroup: () => {
        proof.cutoff = true;
      },
      throttled: () => {
        this.exhausted = true;
      },
      reserve: async (kind: "read" | "token") => {
        if (this.exhausted || this.readCalls + Number(this.includingToken && this.tokenReserved) >= this.maxReads || (kind === "token" && this.tokenReserved)) {
          this.exhausted = true;
          throw Error("Directory call budget");
        }
        // Reserve before awaiting the shared limiter so parallel calls see the same page balance.
        if (kind === "token") this.tokenReserved = true;
        else this.readCalls++;
        for (;;) {
          const wait = this.quota.physical(this.tenant, this.seat, directoryBudgetClock.now(), this.caps);
          if (wait === "deny" || this.exhausted) {
            this.exhausted = true;
            throw Error("Directory call budget");
          }
          if (wait === 0) return;
          await directoryBudgetClock.wait(wait);
        }
      },
    };
    return proof;
  }
}
