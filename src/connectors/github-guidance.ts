import type { Env } from "../env";
import { appSetup, covers, installationState } from "./github-app";
import {
  CAPABILITIES,
  eventLabel,
  guidanceEnabled,
  readiness,
  watchRequirements,
  type Capability,
  type Gap,
  type Readiness,
} from "./github-capabilities";
import { ciRollout, ciSites } from "./github-ci-rollout";
import { sendCardToPerson, updateCard } from "./feishu-api";
import type { CiDestination, WatchKind } from "../registry";
import { parseScope } from "../events";

export const CI_SOURCES = ["ci.check_run", "ci.check_suite", "ci.workflow_run", "ci.status"] as const;
const MENTIONS = ["mention.issue", "mention.pr", "mention.comment", "mention.line"] as const;
export type GuidedFeature = Capability | `setter:${WatchKind}`;
export type RepoSetup = { tenant: string; installation: string; repo: string; id: number; version?: string };
type RecordOfUse = {
  tenant: string;
  installation: string;
  repo: string;
  repo_id: number;
  feature: GuidedFeature;
  until: number;
  result: string | null;
};
type Schedule = {
  tenant: string;
  installation: string;
  version: string;
  next_at: number;
  attempts: number;
  cursor: number;
  waiting: number;
};
const MINUTE = 60_000,
  DAY = 24 * 60 * MINUTE;
const permissionLabels: Record<string, string> = {
  issues: "Issues",
  pull_requests: "Pull requests",
  actions: "Actions",
  statuses: "Commit statuses",
  checks: "Checks",
  contents: "Contents",
};

function steps(gap: Gap, registration: boolean): string[] {
  const lines = Object.entries(gap.permissions)
    .sort()
    .map(
      ([key, level]) =>
        (registration ? "Repository permissions → " : "批准权限更新 → ") +
        permissionLabels[key] +
        " → " +
        (level === "write" ? "Read and write" : "Read-only"),
    );
  if (gap.event && registration) lines.push("Subscribe to events → " + eventLabel(gap.event));
  return lines;
}

export function guidanceSummary(results: Partial<Record<GuidedFeature, Readiness>>, privateReply = false): string {
  const label = (key: string) =>
    ({
      review: "发表审阅",
      push: "推送工作分支",
      draft: "创建草稿 PR",
      "mention.issue": "issue 正文点名",
      "mention.pr": "PR 正文点名",
      "mention.comment": "普通评论点名",
      "mention.line": "行内点名",
    })[key] ?? key.replace(/^ci\./, "");
  const ready: string[] = [],
    pending: string[] = [];
  for (const [key, value] of Object.entries(results)) {
    if (value.state === "ready") ready.push(label(key));
    else
      pending.push(
        label(key) +
          "（" +
          { operator: "等待开通", installation_owner: "等待安装所有者批准", syncing: "等待 GitHub 同步", unknown: "暂时查不到" }[
            value.state
          ] +
          "）",
      );
  }
  const forward = privateReply && Object.values(results).some(r => r.state === "operator" || r.state === "installation_owner")
    ? "可将上面的待办转给 GitHub App 管理员。若需安装批准，请安装所有者查看 GitHub 的权限更新通知"
    : "";
  return [ready.length ? "已可用：" + ready.join("、") : "", pending.join("、"), forward].filter(Boolean).join("。");
}

/** Configuration observations have no authority to execute an operation. Workers resume their own versioned records. */
export class GithubGuidance {
  #processing: Promise<void> = Promise.resolve();

  constructor(
    private env: Env,
    private storage: DurableObjectStorage,
  ) {
    storage.sql.exec(`CREATE TABLE IF NOT EXISTS capability_installations (
      installation TEXT PRIMARY KEY, tenant TEXT NOT NULL, version TEXT NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, cursor INTEGER NOT NULL DEFAULT -1, waiting INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS capability_uses (tenant TEXT NOT NULL, installation TEXT NOT NULL, repo_id INTEGER NOT NULL, repo TEXT NOT NULL, feature TEXT NOT NULL,
        until INTEGER NOT NULL, result TEXT, last_known TEXT, PRIMARY KEY(tenant,installation,repo_id,feature));
      CREATE TABLE IF NOT EXISTS capability_watch_gaps (watch_id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capability_sites (tenant TEXT NOT NULL, repo_id INTEGER NOT NULL, epoch TEXT NOT NULL, next_at INTEGER NOT NULL, PRIMARY KEY (tenant,repo_id));
      CREATE TABLE IF NOT EXISTS capability_ci_waits (version TEXT PRIMARY KEY, tenant TEXT NOT NULL, installation TEXT NOT NULL, repo_id INTEGER NOT NULL,
        repo TEXT NOT NULL, number INTEGER NOT NULL, place TEXT NOT NULL, requester TEXT NOT NULL, dest TEXT NOT NULL, epoch TEXT NOT NULL, pending TEXT NOT NULL,
        expires INTEGER NOT NULL, notice TEXT, first_try INTEGER, UNIQUE(tenant,repo_id,number,place,requester));
      CREATE TRIGGER IF NOT EXISTS capability_ci_cancel AFTER DELETE ON ci_destinations BEGIN
        DELETE FROM capability_ci_waits WHERE tenant=OLD.tenant AND repo_id=OLD.repo_id AND number=OLD.number AND place=OLD.place AND requester=OLD.requester;
      END;
      CREATE TABLE IF NOT EXISTS capability_cards (audience TEXT NOT NULL, app TEXT NOT NULL, person TEXT NOT NULL, created TEXT NOT NULL, message TEXT, shown TEXT, first_try INTEGER,
        PRIMARY KEY(audience,app,person));
      CREATE TABLE IF NOT EXISTS capability_owners (tenant TEXT NOT NULL, installation TEXT NOT NULL, account INTEGER NOT NULL, PRIMARY KEY(tenant,installation,account));`);
  }

  get sql() {
    return this.storage.sql;
  }
  #owns(tenant: string, installation: string) {
    return Boolean(
      this.sql.exec("SELECT 1 FROM github_installations WHERE tenant = ? AND installation_id = ?", tenant, installation).toArray()[0],
    );
  }

  enroll() {
    const rows = this.sql
      .exec<{ tenant: string; installation_id: string }>(
        `SELECT g.tenant,g.installation_id FROM github_installations g
      LEFT JOIN capability_installations c ON c.installation=g.installation_id AND c.tenant=g.tenant
      WHERE c.version IS NULL LIMIT 10`,
      )
      .toArray();
    for (const row of rows) this.install(row.tenant, row.installation_id);
  }

  async configuredSites() {
    let budget = 5;
    for (const site of ciSites(this.env)) {
      const cfg = ciRollout(this.env, site.tenant, site.repo, site.id);
      if (!cfg?.handover) continue;
      const due = this.sql.exec(
        `INSERT INTO capability_sites VALUES(?,?,?,?) ON CONFLICT(tenant,repo_id)
        DO UPDATE SET epoch=excluded.epoch,next_at=excluded.next_at WHERE epoch!=excluded.epoch OR next_at<=?`,
        site.tenant,
        site.id,
        cfg.epoch,
        Date.now() + 60 * MINUTE,
        Date.now(),
      ).rowsWritten;
      if (!due) continue;
      const installs = this.sql
        .exec<{ installation_id: string }>("SELECT installation_id FROM github_installations WHERE tenant=?", site.tenant)
        .toArray();
      for (const { installation_id: installation } of installs) {
        if ((await covers(this.env, installation, site.repo, site.id)) === true) {
          this.firstUse({ ...site, installation });
          break;
        }
      }
      if (--budget === 0) break;
    }
  }

  version(tenant: string, installation: string) {
    return this.sql
      .exec<{ version: string }>(
        `SELECT c.version FROM capability_installations c
      JOIN github_installations g ON g.tenant=c.tenant AND g.installation_id=c.installation
      WHERE c.tenant=? AND c.installation=?`,
        tenant,
        installation,
      )
      .toArray()[0]?.version;
  }

  install(tenant: string, installation: string) {
    if (!guidanceEnabled(this.env) || !this.#owns(tenant, installation)) return;
    const previous = this.sql.exec<Schedule>("SELECT * FROM capability_installations WHERE installation = ?", installation).toArray()[0];
    if (previous?.tenant === tenant) return;
    this.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM capability_uses WHERE installation = ?", installation);
      this.sql.exec("DELETE FROM capability_ci_waits WHERE installation = ?", installation);
      this.sql.exec("DELETE FROM capability_owners WHERE installation = ? AND tenant != ?", installation, tenant);
      this.sql.exec(
        "INSERT OR REPLACE INTO capability_installations(installation,tenant,version,next_at) VALUES(?,?,?,?)",
        installation,
        tenant,
        crypto.randomUUID(),
        Date.now(),
      );
      for (const key of MENTIONS) this.#use({ tenant, installation, id: 0, repo: "" }, key, 0);
    });
  }

  #use(target: RepoSetup, feature: GuidedFeature, until: number): boolean {
    const { tenant, installation, id, repo } = target;
    return (
      this.sql.exec(
        `INSERT INTO capability_uses(tenant,installation,repo_id,repo,feature,until) VALUES(?,?,?,?,?,?)
      ON CONFLICT(tenant,installation,repo_id,feature) DO UPDATE SET repo=excluded.repo,
      until=CASE WHEN until=0 OR excluded.until=0 THEN 0 ELSE MAX(until,excluded.until) END
      WHERE repo!=excluded.repo OR (until!=0 AND (excluded.until=0 OR until<excluded.until))`,
        tenant,
        installation,
        id,
        repo,
        feature,
        until,
      ).rowsWritten > 0
    );
  }

  /** Called after coverage is proved at the ordinary entry point. A daily sweep checks quiet repositories too. */
  firstUse(target: RepoSetup) {
    if (!guidanceEnabled(this.env) || !this.#owns(target.tenant, target.installation)) return false;
    this.install(target.tenant, target.installation);
    const keys = ciRollout(this.env, target.tenant, target.repo, target.id)?.handover ? [...MENTIONS, ...CI_SOURCES] : MENTIONS;
    let added = false;
    for (const key of keys) if (this.#use(target, key, 0)) added = true;
    if (added) this.wake(target.installation);
    return added;
  }

  wake(installation: string) {
    this.sql.exec("UPDATE capability_installations SET next_at = MIN(next_at, ?) WHERE installation = ?", Date.now(), installation);
  }

  owners(tenant: string, installation: string, accounts?: number[]) {
    if (!this.#owns(tenant, installation)) return [];
    if (accounts)
      this.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM capability_owners WHERE tenant=? AND installation=?", tenant, installation);
        for (const account of new Set(accounts))
          this.sql.exec("INSERT INTO capability_owners VALUES(?,?,?)", tenant, installation, account);
        this.wake(installation);
      });
    return this.sql
      .exec<{ account: number }>("SELECT account FROM capability_owners WHERE tenant=? AND installation=?", tenant, installation)
      .toArray()
      .map((row) => row.account);
  }

  rememberCi(
    target: RepoSetup,
    number: number,
    place: string,
    requester: string,
    dest: CiDestination,
    results: Partial<Record<GuidedFeature, Readiness>>,
  ) {
    const roll = ciRollout(this.env, target.tenant, target.repo, target.id);
    const pending = CI_SOURCES.filter((key) => results[key]?.state !== "ready");
    if (!roll || !pending.length || !this.#owns(target.tenant, target.installation)) return;
    this.sql.exec(
      `INSERT OR IGNORE INTO capability_ci_waits(version,tenant,installation,repo_id,repo,number,place,requester,dest,epoch,pending,expires)
      SELECT ?,tenant,?,repo_id,?,number,place,requester,dest,?,?,? FROM ci_destinations
      WHERE tenant=? AND repo_id=? AND number=? AND place=? AND requester=? AND dest=?`,
      crypto.randomUUID(),
      target.installation,
      target.repo,
      roll.epoch,
      JSON.stringify(pending),
      Date.now() + 7 * DAY,
      target.tenant,
      target.id,
      number,
      place,
      requester,
      JSON.stringify(dest),
    );
  }

  async #ciUpdates(row: Schedule, current: () => boolean) {
    type Wait = {
      version: string;
      repo: string;
      repo_id: number;
      number: number;
      dest: string;
      epoch: string;
      expires: number;
      pending: string;
      notice: string | null;
      first_try: number | null;
    };
    const waits = this.sql
      .exec<Wait>(
        `SELECT w.* FROM capability_ci_waits w JOIN ci_destinations d USING(tenant,repo_id,number,place,requester)
      WHERE w.installation=? AND w.tenant=? AND d.dest=w.dest ORDER BY w.expires`,
        row.installation,
        row.tenant,
      )
      .toArray();
    for (const wait of waits) {
      const drop = () => this.sql.exec("DELETE FROM capability_ci_waits WHERE version=?", wait.version);
      if (!current()) return;
      const rollout = ciRollout(this.env, row.tenant, wait.repo, wait.repo_id);
      if (rollout?.epoch !== wait.epoch || !rollout.handover) {
        drop();
        continue;
      }
      const pending: string[] = JSON.parse(wait.pending);
      const ready = this.sql
        .exec<{ feature: string }>(
          "SELECT feature FROM capability_uses WHERE tenant=? AND installation=? AND repo_id=? AND json_extract(result,'$.state')='ready'",
          row.tenant,
          row.installation,
          wait.repo_id,
        )
        .toArray()
        .map((x) => x.feature);
      const expired = Date.now() >= wait.expires;
      const gained: string[] = expired ? [] : wait.notice ? JSON.parse(wait.notice) : pending.filter((key) => ready.includes(key));
      if (gained.some((key) => !ready.includes(key))) continue;
      if (!expired && !gained.length) continue;
      const dest: CiDestination = JSON.parse(wait.dest);
      const { ciHandoverStands, ciChatTarget } = await import("./github-ci-chat");
      const visible = await ciHandoverStands(this.env, row.tenant, wait.repo, wait.repo_id, wait.number, wait.epoch, dest);
      if (visible === "later") continue;
      if (visible !== "visible") {
        drop();
        continue;
      }
      const { deliverFeishu } = await import("./feishu");
      const live = this.sql
        .exec(
          `SELECT 1 FROM capability_ci_waits w JOIN ci_destinations d USING(tenant,repo_id,number,place,requester)
        WHERE w.version=? AND w.dest=d.dest`,
          wait.version,
        )
        .toArray().length;
      if (!current() || !live) continue;
      // A lost receipt can be retried only while Feishu still deduplicates the original message.
      if (wait.first_try && Date.now() - wait.first_try >= 60 * MINUTE) {
        drop();
        continue;
      }
      const delta = JSON.stringify(gained);
      this.sql.exec(
        "UPDATE capability_ci_waits SET notice=?,first_try=COALESCE(first_try,?) WHERE version=?",
        delta,
        Date.now(),
        wait.version,
      );
      const text = !gained.length ? "CI 来源的开通等待已到期。" : "CI 跟进已开始接收 " + gained.map((k) => k.slice(3)).join("、") + "。";
      await deliverFeishu(this.env, parseScope(dest.scope), ciChatTarget(dest), {
        id: 0,
        idem: "ci-setup:" + wait.version + ":" + delta,
        text,
      });
      const rest = pending.filter((key) => !gained.includes(key));
      if (rest.length && !expired)
        this.sql.exec(
          "UPDATE capability_ci_waits SET pending=?,notice=NULL,first_try=NULL WHERE version=?",
          JSON.stringify(rest),
          wait.version,
        );
      else drop();
    }
  }

  async inspect(target: RepoSetup, features: readonly GuidedFeature[]): Promise<Partial<Record<GuidedFeature, Readiness>>> {
    if (!guidanceEnabled(this.env) || !this.#owns(target.tenant, target.installation)) return {};
    this.install(target.tenant, target.installation);
    if (target.version && this.version(target.tenant, target.installation) !== target.version) return {};
    for (const key of features) this.#use(target, key, Date.now() + 7 * DAY);
    this.wake(target.installation);
    await this.#serialProbe(target.installation, true, target.id, features);
    if (target.version && this.version(target.tenant, target.installation) !== target.version) return {};
    return Object.fromEntries(
      this.sql
        .exec<RecordOfUse>(
          "SELECT * FROM capability_uses WHERE tenant=? AND installation=? AND repo_id=?",
          target.tenant,
          target.installation,
          target.id,
        )
        .toArray()
        .filter((row) => features.includes(row.feature))
        .map((row) => [row.feature, row.result ? JSON.parse(row.result) : { state: "unknown" }]),
    );
  }

  // Each probe persists its snapshot and card receipts before the next one can edit them.
  #serialProbe(installation: string, fresh: boolean, repoId?: number, features?: readonly GuidedFeature[]) {
    const work = this.#processing.then(() => this.#probe(installation, fresh, repoId, features));
    this.#processing = work.catch(() => {});
    return work;
  }

  async #probe(installation: string, fresh: boolean, repoId?: number, features?: readonly GuidedFeature[]) {
    const row = this.sql.exec<Schedule>("SELECT * FROM capability_installations WHERE installation=?", installation).toArray()[0];
    if (!row) return;
    if (!this.#owns(row.tenant, installation)) {
      this.storage.transactionSync(() => {
        this.sql.exec("DELETE FROM capability_ci_waits WHERE installation=? AND tenant=?", installation, row.tenant);
        this.sql.exec("DELETE FROM capability_uses WHERE installation=? AND tenant=?", installation, row.tenant);
        this.sql.exec("DELETE FROM capability_owners WHERE installation=? AND tenant=?", installation, row.tenant);
        this.sql.exec("DELETE FROM capability_installations WHERE version=?", row.version);
      });
      return;
    }
    const current = () =>
      this.#owns(row.tenant, installation) &&
      this.sql.exec("SELECT 1 FROM capability_installations WHERE installation=? AND version=?", installation, row.version).toArray()
        .length > 0;
    const checked = await installationState(this.env, installation);
    if (!current()) return;
    this.sql.exec("DELETE FROM capability_uses WHERE installation=? AND until>0 AND until<=?", installation, Date.now());
    const page =
      repoId === undefined
        ? this.sql
            .exec<{ repo_id: number }>(
              "SELECT DISTINCT repo_id FROM capability_uses WHERE tenant=? AND installation=? AND repo_id>? ORDER BY repo_id LIMIT 6",
              row.tenant,
              installation,
              row.cursor,
            )
            .toArray()
            .map((r) => r.repo_id)
        : [repoId];
    const more = page.length > 5;
    const through = page[Math.min(5, page.length) - 1] ?? row.cursor;
    const uses = this.sql
      .exec<RecordOfUse>(
        "SELECT * FROM capability_uses WHERE tenant=? AND installation=? AND repo_id>=? AND repo_id<=? ORDER BY repo_id,feature",
        row.tenant,
        installation,
        page[0] ?? 0,
        through,
      )
      .toArray()
      .filter((r) => !features || features.includes(r.feature));
    let next = DAY;
    let registration: ReturnType<typeof appSetup> | undefined;
    const app = () => (registration ??= appSetup(this.env, fresh));
    const coverage = new Map<number, boolean | "unknown">();
    for (const use of uses) {
      if (!current()) return;
      if (use.repo_id && checked.state === "ok" && !coverage.has(use.repo_id)) {
        coverage.set(use.repo_id, await covers(this.env, installation, use.repo, use.repo_id).catch(() => "unknown" as const));
      }
      if (!current()) return;
      const ciDisabled = use.feature.startsWith("ci.") && !ciRollout(this.env, use.tenant, use.repo, use.repo_id)?.handover;
      if (ciDisabled) {
        this.sql.exec(
          "DELETE FROM capability_uses WHERE tenant=? AND installation=? AND repo_id=? AND feature=?",
          row.tenant,
          installation,
          use.repo_id,
          use.feature,
        );
        continue;
      }
      if (checked.state === "gone" || coverage.get(use.repo_id) === false) {
        this.sql.exec("DELETE FROM capability_uses WHERE tenant=? AND installation=? AND repo_id=?", row.tenant, installation, use.repo_id);
        this.sql.exec(
          "DELETE FROM capability_ci_waits WHERE tenant=? AND installation=? AND repo_id=?",
          row.tenant,
          installation,
          use.repo_id,
        );
        continue;
      }
      const key = use.feature;
      const need = key.startsWith("setter:")
        ? watchRequirements(key.split(":")[1] as WatchKind, false, false)
        : CAPABILITIES[key as Capability];
      const result =
        checked.state === "ok" && coverage.get(use.repo_id) !== "unknown"
          ? await readiness(need, checked, app)
          : ({ state: "unknown" } as const);
      if (!current()) return;
      const observed = JSON.stringify(result);
      this.sql.exec(
        `UPDATE capability_uses SET result=?, last_known=COALESCE(?,last_known) WHERE tenant=? AND installation=? AND repo_id=? AND feature=? AND until=?`,
        observed,
        result.state === "unknown" ? null : observed,
        row.tenant,
        installation,
        use.repo_id,
        key,
        use.until,
      );
      if (result.state !== "ready") next = Math.min(next, Math.min(60, 2 ** Math.min(row.attempts + 1, 6)) * MINUTE);
    }
    if (!current()) return;
    if (fresh) this.wake(installation);
    else {
      const waiting = next !== DAY || row.waiting === 1;
      const delay = waiting ? Math.min(60, 2 ** Math.min(row.attempts + 1, 6)) * MINUTE : DAY;
      this.sql.exec(
        "UPDATE capability_installations SET next_at=?,attempts=?,cursor=?,waiting=? WHERE installation=? AND version=?",
        Date.now() + (more ? 1_000 : delay),
        more ? row.attempts : waiting ? row.attempts + 1 : 0,
        more ? through : -1,
        more && waiting ? 1 : 0,
        installation,
        row.version,
      );
    }
    // DM delivery is retried by the alarm. A slow/unavailable chat service must not block a user's operation.
    if (!fresh && checked.state === "ok" && current()) {
      await this.#ciUpdates(row, current);
      await this.#cards(row, checked, app, current);
    }
  }

  async #cards(
    row: Schedule,
    installed: Extract<Awaited<ReturnType<typeof installationState>>, { events: string[] }>,
    app: () => ReturnType<typeof appSetup>,
    current: () => boolean,
  ) {
    const own = this.sql
      .exec<{
        result: string;
      }>("SELECT last_known AS result FROM capability_uses WHERE tenant=? AND installation=? AND last_known IS NOT NULL", row.tenant, row.installation)
      .toArray();
    const operator = this.sql
      .exec<{
        result: string;
      }>("SELECT DISTINCT u.last_known AS result FROM capability_uses u JOIN github_installations i ON i.installation_id=u.installation AND i.tenant=u.tenant WHERE json_extract(u.last_known,'$.state')='operator' AND (u.until=0 OR u.until>?)", Date.now())
      .toArray();
    this.sql.exec(
      "DELETE FROM capability_watch_gaps WHERE NOT EXISTS(SELECT 1 FROM chat_repo_watches w WHERE w.watch_id=capability_watch_gaps.watch_id AND w.status='waiting')",
    );
    const watched = ` FROM capability_watch_gaps c JOIN chat_repo_watches w USING(watch_id) JOIN github_installations i ON i.installation_id=w.installation AND i.tenant=w.tenant WHERE w.status='waiting' AND w.until>?`;
    own.push(
      ...this.sql
        .exec<{
          result: string;
        }>("SELECT DISTINCT c.result" + watched + " AND w.installation=? AND w.tenant=?", Date.now(), row.installation, row.tenant)
        .toArray(),
    );
    operator.push(
      ...this.sql
        .exec<{ result: string }>("SELECT DISTINCT c.result" + watched + " AND json_extract(c.result,'$.state')='operator'", Date.now())
        .toArray(),
    );
    const items = (uses: { result: string }[], state: string) =>
      [
        ...new Set(
          uses.flatMap((u) => {
            const r = JSON.parse(u.result!) as Readiness;
            return r.state === state && "gap" in r ? steps(r.gap, state === "operator") : [];
          }),
        ),
      ].sort();
    const existing = this.sql
      .exec(
        "SELECT 1 FROM capability_cards WHERE audience IN (?,?) LIMIT 1",
        "app:" + this.env.GITHUB_APP_ID,
        "installation:" + row.version,
      )
      .toArray().length;
    if (!operator.length && !items(own, "installation_owner").length && !existing) return;
    const registration = await app();
    if (!current()) return;
    const admins = this.sql
      .exec<{ app_id: string; open_id: string }>("SELECT app_id,open_id FROM operator_contacts WHERE connector='feishu'")
      .toArray();
    for (const admin of admins) {
      if (!registration) break;
      if (!current()) return;
      await this.#card(
        "app:" + this.env.GITHUB_APP_ID,
        admin.app_id,
        admin.open_id,
        registration.settings,
        items(operator, "operator"),
        () =>
          current() &&
          this.sql
            .exec("SELECT 1 FROM operator_contacts WHERE connector='feishu' AND app_id=? AND open_id=?", admin.app_id, admin.open_id)
            .toArray().length > 0,
      );
    }
    if (!installed.html_url || !installed.owner || !current()) return;
    const accounts = installed.owner.type === "User" ? [installed.owner.id] : this.owners(row.tenant, row.installation);
    for (const account of accounts) {
      const linked = this.sql
        .exec<{
          grant_name: string;
          binding: string;
        }>("SELECT grant_name,binding FROM github_people WHERE tenant=? AND account=?", row.tenant, String(account))
        .toArray()[0];
      if (!linked?.binding) continue;
      const to = await this.env.GITHUB_GRANTS.getByName(linked.grant_name).installationOwnerContact(
        row.tenant,
        account,
        linked.binding,
        installed.owner,
      );
      const verified = () =>
        current() &&
        (installed.owner!.type === "User" || this.owners(row.tenant, row.installation).includes(account)) &&
        this.sql
          .exec("SELECT 1 FROM github_people WHERE tenant=? AND account=? AND binding=?", row.tenant, String(account), linked.binding)
          .toArray().length > 0 &&
        this.sql.exec("SELECT 1 FROM feishu_apps WHERE tenant=? AND app_id=?", row.tenant, to?.app ?? "").toArray().length > 0;
      if (to && verified())
        await this.#card("installation:" + row.version, to.app, to.person, installed.html_url, items(own, "installation_owner"), verified);
    }
  }

  async #card(audience: string, app: string, person: string, url: string, items: string[], valid: () => boolean) {
    const row = () =>
      this.sql
        .exec<{
          created: string;
          shown: string | null;
          message: string | null;
          first_try: number | null;
        }>("SELECT * FROM capability_cards WHERE audience=? AND app=? AND person=?", audience, app, person)
        .toArray()[0];
    let record = row();
    if ((!items.length && !record) || !valid()) return;
    if (!record) {
      // Adopt an existing #223 receipt or its exact in-flight Feishu idempotency key on rollout.
      const legacy =
        audience.startsWith("app:") &&
        this.sql
          .exec<{
            gap: string;
            contact: string;
            made: number;
            message_id: string | null;
            next_at: number;
            tries: number;
          }>("SELECT * FROM setup_cards WHERE contact=? AND (state='sent' OR (state='pending' AND tries>0)) ORDER BY message_id IS NULL,made DESC LIMIT 1", app + ":" + person)
          .toArray()[0];
      const key = legacy ? "setup:" + legacy.gap + ":" + legacy.contact + ":" + legacy.made : "github-guidance:" + crypto.randomUUID();
      this.sql.exec(
        "INSERT OR IGNORE INTO capability_cards(audience,app,person,created,message,first_try) VALUES(?,?,?,?,?,?)",
        audience,
        app,
        person,
        key,
        legacy ? legacy.message_id : null,
        legacy && !legacy.message_id ? legacy.made : null,
      );
      record = row()!;
    }
    const shown = JSON.stringify([url, items]);
    if (record.shown === shown) return;
    const next = this.next();
    const checkTime = next ? `下次自动检查约在 ${new Date(next).toISOString().slice(11, 16)}（UTC）。` : "";
    const card = {
      header: { title: { tag: "plain_text", content: items.length ? "GitHub 功能需要开通" : "GitHub 设置已更新" } },
      elements: [
        {
          tag: "div",
          text: {
            tag: "plain_text",
            content: items.length
              ? items.join("\n") + "\n保存后会自动复核。" + checkTime
              : "本次待办已结束。",
          },
        },
        ...(items.length
          ? [{ tag: "action", actions: [{ tag: "button", text: { tag: "plain_text", content: "打开 GitHub 设置" }, url }] }]
          : []),
      ],
    };
    if (!valid()) return;
    const id = record.message;
    if (!id && record.first_try && Date.now() - record.first_try >= 60 * MINUTE) return;
    if (!id) this.sql.exec("UPDATE capability_cards SET first_try=COALESCE(first_try,?) WHERE created=?", Date.now(), record.created);
    const message = id
      ? (await updateCard(this.env, app, id, card), id)
      : await sendCardToPerson(this.env, app, person, record.created, card);
    if (!valid()) return;
    this.sql.exec(
      "UPDATE capability_cards SET message=?,shown=? WHERE audience=? AND app=? AND person=? AND created=?",
      message,
      shown,
      audience,
      app,
      person,
      record.created,
    );
  }

  async due() {
    for (const row of this.sql
      .exec<Schedule>("SELECT * FROM capability_installations WHERE next_at<=? ORDER BY next_at LIMIT 10", Date.now())
      .toArray()) {
      try {
        await this.#serialProbe(row.installation, false);
      } catch {
        this.sql.exec("UPDATE capability_installations SET next_at=? WHERE version=?", Date.now() + 2 * MINUTE, row.version);
      }
    }
  }

  next() {
    return this.sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM capability_installations").one().at;
  }
}
