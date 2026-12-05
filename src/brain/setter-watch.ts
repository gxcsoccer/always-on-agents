import { compareTrigger } from "../connector-triggers";
import { prepareGithubTriggers, triggerMode, type GithubTriggers } from "../connectors/github-trigger-dispatch";
import type { EventBindingPort } from "../connectors/declarations";
import { scopeName } from "../events";
import { watchHandoffPort, watchSignal, watchTriggerMatches } from "../connectors/github-watch-trigger";
import type { Env } from "../env";
import { MAX_WATCHED_REPOS, WATCH_DEADLINE_MS, registry, type WatchKind } from "../registry";
import { guidanceEnabled } from "../connectors/github-capabilities";
import { dueBy, nextWithin, withinHours, type WorkHours } from "../watch-hours";
import { kindWords, setterAccess, setterSummary, type Dest, type SetterEvent, type SetterWatchSpec } from "../connectors/github-watch";
import { basisHoldsNow, basisOf, requireHeld, type PlatformStanding } from "./basis";
import { toSync, type Mark } from "./delegation";
import type { BrainStore, Row } from "./store";

type Subscription = { version: string; spec: string; basis: string; created_at: number; active_at: number | null; ended: number };
type Words = { version: string; event?: SetterEvent; added?:WatchKind[] };
type Check = "yes" | "no" | "later";
const MINUTE = 60_000;

export class SetterWatches {
  constructor(private store: BrainStore, private host: {
    env: Env;
    enqueue(idem: string, kind: string, item: Words, dest: Dest): void;
    settle(): Promise<void>;
    platform(bases: string[]): Promise<PlatformStanding>;
    hours(): Promise<WorkHours>;
  }) {}

  #row(version: string) {
    return this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE version = ? AND ended = 0", version)[0];
  }

  set(spec: SetterWatchSpec, version: string, source: string, marks: Mark[]): boolean {
    const { tenant, kind, id } = this.store.scope();
    if (!tenant || kind !== "chat" || spec.dest.chat !== id || !marks.length) return false;
    return this.store.transaction(() => {
      const existing = this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE version = ?", version)[0];
      if (existing) return !existing.ended && existing.spec === JSON.stringify(spec);
      if (this.store.rows("SELECT 1 FROM outbox WHERE idem = ?", "watch-setter-notice:" + version).length) return false;
      const previous = this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE setter = ? AND repo_id = ? AND ended = 0", spec.setter, spec.repoId)[0];
      if (!previous && this.store.rows<{ n: number }>("SELECT COUNT(*) AS n FROM setter_watches WHERE ended = 0")[0].n >= MAX_WATCHED_REPOS) return false;
      if (previous) this.#end(previous, false);
      const now = Date.now();
      const basis = "setter-watch:" + version;
      this.store.setMeta("basis:" + basis, JSON.stringify({ source, marks, pins: { [spec.repo]: spec.repoId } }));
      this.store.sql.exec("INSERT INTO setter_watches(version,setter,repo_id,spec,basis,created_at,check_at) VALUES (?,?,?,?,?,?,?)", version, spec.setter, spec.repoId, JSON.stringify(spec), basis, now, now + 60 * MINUTE);
      for (const k of spec.requested ?? []) if (!spec.kinds.includes(k)) this.store.sql.exec("INSERT INTO setter_setup_kinds(version,kind) VALUES(?,?)",version,k);
      requireHeld(this.store, basis);
      this.host.enqueue("watch-setter-notice:" + version, "setter-notice", { version }, spec.dest);
      return true;
    });
  }

  kinds(setter: string, repoId: number) {
    const row = this.store.rows<Subscription>("SELECT spec FROM setter_watches WHERE setter = ? AND repo_id = ? AND ended = 0", setter, repoId)[0];
    if (!row) return;
    const spec = JSON.parse(row.spec) as SetterWatchSpec;
    return (guidanceEnabled(this.host.env) && spec.requested) || spec.kinds;
  }

  cancel(setter: string, repoId: number): boolean {
    const row = this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE setter = ? AND repo_id = ? AND ended = 0", setter, repoId)[0];
    if (row) this.#end(row, false);
    return Boolean(row);
  }

  #end(row: Subscription, tell: boolean): void {
    this.store.transaction(() => {
      if (!this.#row(row.version)) return;
      this.store.sql.exec("UPDATE setter_watches SET ended = 1, check_at = ? WHERE version = ?", Date.now(), row.version);
      this.store.sql.exec("DELETE FROM setter_setup_kinds WHERE version=?",row.version);
      toSync(this.store, (basisOf(this.store, row.basis).marks ?? []).map((mark) => mark.subject));
      this.store.sql.exec(`UPDATE outbox SET text = '', status = CASE WHEN uncertain = 1 THEN 'unverified' ELSE 'void' END
        WHERE status = 'pending' AND idem IN (SELECT idem FROM watch_out WHERE kind IN ('setter-notice','setter-event') AND json_extract(item,'$.version') = ?)`, row.version);
      if (tell) this.host.enqueue("watch-setter-stop:" + row.version, "setter-stop", { version: row.version }, (JSON.parse(row.spec) as SetterWatchSpec).dest);
    });
  }

  #local(row: Subscription): Check {
    if (!this.#row(row.version)) return "no";
    const left = this.store.rows("SELECT 1 FROM side_chat_members WHERE person = ? AND left_at >= ?", (JSON.parse(row.spec) as SetterWatchSpec).setter, row.created_at);
    if (left.length) return "no";
    const basis = basisHoldsNow(this.store, row.basis);
    return basis === "none" ? "no" : basis;
  }

  async #check(row: Subscription): Promise<Check> {
    let ok = this.#local(row);
    if (ok === "later") {
      await this.host.settle().catch(() => undefined);
      ok = this.#local(row);
    }
    if (ok === "yes") {
      const platform = await this.host.platform([row.basis]).catch(() => "later" as const);
      ok = platform === "unverifiable" ? "no" : platform;
    }
    if (ok === "yes") ok = await setterAccess(this.host.env, this.store.scope().tenant, JSON.parse(row.spec)).then(verdict => verdict.state).catch(() => "later" as const);
    if (ok === "yes") ok = this.#local(row);
    if (ok === "no") this.#end(row, true);
    return ok;
  }

  #eligible(row: Subscription, event: SetterEvent, triggers?: GithubTriggers): boolean {
    const spec = JSON.parse(row.spec) as SetterWatchSpec;
    const kind = "watch" in event ? event.watch : event.kind;
    const subscribed = spec.kinds.includes(kind);
    const setupAt = !subscribed && guidanceEnabled(this.host.env) && spec.requested?.includes(kind)
      ? this.store.rows<{enabled_at:number|null}>("SELECT enabled_at FROM setter_setup_kinds WHERE version=? AND kind=?",row.version,kind)[0]?.enabled_at : null;
    const start = subscribed ? row.active_at : setupAt;
    const eligible = row.active_at !== null && start != null && start <= Math.min(event.received_at, "at" in event ? event.at : event.opened_at)
      && spec.installation === event.installation && spec.repoId === event.repo_id && spec.repo === event.repo;
    const report = (name: string, fields: { site: string }) => this.store.log(name, fields);
    if (triggers) return triggers.choose("watch", () => eligible,
      c => watchTriggerMatches(spec, event, row.active_at, setupAt, c.trigger), Object.is, report);
    compareTrigger("watch", eligible, () => watchTriggerMatches(spec, event, row.active_at, setupAt), report);
    return eligible;
  }

  // The first read and the enqueue boundary both use this candidate's own evidence. Only IDs enter the queue.
  async accept(event: SetterEvent, versions: string[]): Promise<boolean> {
    const idem = "event_key" in event ? `watch-setter-event:${event.repo_id}:${event.event_key}` : `watch:${this.store.scope().id}:${event.repo_id}:${event.kind}:${event.object_id}`;
    const queued = () => this.store.rows("SELECT 1 FROM outbox WHERE idem = ?", idem).length > 0;
    if (queued() || Date.now() >= event.deadline) return true;
    const triggers = triggerMode(this.host.env) === "off" ? undefined : await prepareGithubTriggers(this.host.env);
    for (const version of versions) {
      const row = this.#row(version);
      if (!row || !this.#eligible(row, event, triggers)) continue;
      const check = await this.#check(row);
      if (check === "later") return false;
      if (check !== "yes") continue;
      const spec = JSON.parse(row.spec) as SetterWatchSpec;
      const read = await setterSummary(this.host.env, this.store.scope().tenant, spec, event);
      if (read === "later") return false;
      if (read === "no") this.#end(row, true);
      if (typeof read === "string") continue;
      const claim = async (): ReturnType<EventBindingPort["recheckBeforeHandoff"]> => {
        const standing = await this.#check(row);
        if (standing === "later") return;
        if (standing !== "yes" || this.#local(row) !== "yes") return "void";
        if (queued()) return "already_claimed";
        if (Date.now() >= event.deadline) return "void";
        this.host.enqueue(idem, "setter-event", { version, event }, spec.dest);
        return "claimed";
      };
      // Both modes hand off through the existing outbox receipt. The declaration port sees
      // a verified signal and a generation scoped to this immutable subscription version.
      let result;
      if (triggers?.serving) {
        const signal = { ...watchSignal(event), delivery: idem };
        const scope = this.store.scope();
        const definition = triggers.serving.trigger(signal.trigger);
        const port = watchHandoffPort({ definition, generation: row.created_at, resource: JSON.stringify([spec.installation, spec.repoId]),
          place: scopeName({ tenant: scope.tenant, kind: "chat", id: spec.dest.chat }), delivery: idem }, claim);
        result = await port.recheckBeforeHandoff(row.created_at, signal, scopeName(scope));
      } else result = await claim();
      if (result === undefined) return false;
      if (result !== "void" || Date.now() >= event.deadline) return true;
    }
    return true;
  }

  async gate(kind: string, item: Words, out: Row, late: (now: number) => boolean): Promise<"send" | "void" | { hold: number }> {
    const send = (text: string) => {
      this.store.sql.exec("UPDATE outbox SET text = ? WHERE idem = ? AND status = 'pending'", text, out.idem);
      return "send" as const;
    };
    if (kind === "setter-stop") return late(Date.now()) ? "void" : send("本群的一项个人关注已停止，后续不会再收到这项关注的更新。");
    const triggers = item.event && triggerMode(this.host.env) !== "off" ? await prepareGithubTriggers(this.host.env) : undefined;
    const row = this.#row(item.version);
    if (!row) return "void";
    const spec = JSON.parse(row.spec) as SetterWatchSpec;
    const tenant = this.store.scope().tenant;
    const event = item.event;
    if (event && (Date.now() >= event.deadline || late(Date.now()))) return "void";
    const hours = event && "at" in event ? await this.host.hours().catch(() => undefined) : undefined;
    if (event && "at" in event && !hours) return { hold: Math.min(event.deadline, Date.now() + MINUTE) };
    const deadline = event ? (hours ? Math.min(dueBy(event.received_at, hours), event.deadline) : event.deadline) : row.created_at + (item.added ? 7*86_400_000 : WATCH_DEADLINE_MS);
    const expired = () => Date.now() >= deadline || late(Date.now());
    const hold = () => ({ hold: Math.min(deadline, Date.now() + MINUTE) });
    if (expired()) {
      if (!event && row.active_at === null) this.#end(row, false);
      return "void";
    }
    const check = await this.#check(row);
    if (check !== "yes") return check === "later" ? hold() : "void";
    if (!event) {
      if (item.added) {
        if (!guidanceEnabled(this.host.env) || expired() || !item.added.every(k=>spec.requested?.includes(k))) return "void";
        const states = await registry(this.host.env).githubSetupFor({tenant,repo:spec.repo,id:spec.repoId,installation:spec.installation}, item.added.map(k=>`setter:${k}` as const));
        if (!item.added.every(k=>states[`setter:${k}`]?.state === "ready")) return hold();
        const current = await this.#check(row);
        if (current !== "yes" || expired()) return current === "later" && !expired() ? hold() : "void";
        return send("已开通 "+kindWords(item.added)+"，这些更新也将对本群所有成员可见。");
      }
      if (row.active_at !== null) return "void";
      await registry(this.host.env).registerSetterRoute(tenant, spec.dest.chat, row.version, spec.repoId, spec.installation, spec.requested ?? spec.kinds, row.created_at);
      if (!this.#row(row.version)) {
        await registry(this.host.env).removeSetterRoute(tenant, spec.dest.chat, row.version);
        return "void";
      }
      // The setup message names a private repository. Recheck the audience after the route registration RPC.
      const standing = await this.#check(row);
      if (standing !== "yes" || expired()) return standing === "later" && !expired() ? hold() : "void";
      const requested = spec.requested ?? spec.kinds;
      const pulls = requested.length > 0 && requested.every(k => k === "pr" || k.startsWith("pr."));
      const issues = requested.length > 0 && requested.every(k => k === "issue" || k.startsWith("issue."));
      const link = `https://github.com/${spec.repo}${pulls ? "/pulls" : issues ? "/issues" : ""}`;
      const watched = spec.kinds.length ? `关注 ${kindWords(spec.kinds)}` : "等待开通关注";
      const missing = spec.missing?.length ? `（${spec.requested ? "等待开通" : "本次未订阅"}：${spec.missing.join("、")}）` : "";
      const cadence = [spec.kinds.some(k => k === "pr" || k === "issue") && "新建时通知", spec.kinds.some(k => k.includes(".")) && "后续更新在工作时间推送"].filter(Boolean).join("，");
      return send(`使用设置人的 GitHub 授权${watched}${missing}。 ${link}\n${cadence && cadence + "。"}此仓库的更新摘要将对本群所有成员可见。取消关注或授权失效后停止。`);
    }
    if (!this.#eligible(row, event, triggers) || expired()) return "void";
    if (hours && !withinHours(Date.now(), hours)) return { hold: Math.min(deadline, nextWithin(Date.now(), hours)) };
    const read = await setterSummary(this.host.env, tenant, spec, event).catch(() => "later" as const);
    if (read === "no") this.#end(row, true);
    if (typeof read === "string") return read === "later" ? hold() : "void";
    const last = await this.#check(row);
    if (expired() || last === "no") return "void";
    if (last === "later" || this.#local(row) !== "yes") return hold();
    if (hours && !withinHours(Date.now(), hours)) return { hold: Math.min(deadline, nextWithin(Date.now(), hours)) };
    return send(read.text);
  }

  noticeResult(version: string, delivered: boolean, added?:WatchKind[]): void {
    if (added) {
      for (const k of added) this.store.sql.exec("UPDATE setter_setup_kinds SET enabled_at=? WHERE version=? AND kind=? AND enabled_at IS NULL",delivered && guidanceEnabled(this.host.env) ? Date.now() : null,version,k);
      return;
    }
    const row = this.#row(version);
    if (!row || row.active_at !== null) return;
    if (!delivered) this.#end(row, false);
    else this.store.sql.exec("UPDATE setter_watches SET active_at = ? WHERE version = ? AND ended = 0 AND active_at IS NULL", Date.now(), version);
  }

  /** The list discloses only the number of currently usable personal subscriptions. */
  async listed(): Promise<number> {
    let count = 0;
    for (const row of this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE ended = 0 AND active_at IS NOT NULL")) {
      if (await this.#check(row) === "yes") count++;
    }
    return count;
  }

  nextWake(): number | null {
    return this.store.rows<{ at: number | null }>("SELECT MIN(check_at) AS at FROM setter_watches")[0].at;
  }

  async due(now: number): Promise<void> {
    for (const row of this.store.rows<Subscription>("SELECT * FROM setter_watches WHERE check_at <= ? ORDER BY check_at LIMIT 5", now)) {
      this.store.sql.exec("UPDATE setter_watches SET check_at = ? WHERE version = ?", now + MINUTE, row.version);
      if (row.ended) {
        await registry(this.host.env).removeSetterRoute(this.store.scope().tenant, this.store.scope().id, row.version);
        this.store.sql.exec("DELETE FROM setter_watches WHERE version = ? AND ended = 1", row.version);
      } else if (row.active_at === null && now - row.created_at >= WATCH_DEADLINE_MS) {
        this.#end(row, false);
      } else if (await this.#check(row) === "yes") {
        await this.#newKinds(row);
        this.store.sql.exec("UPDATE setter_watches SET check_at = ? WHERE version = ? AND ended = 0", now + 60 * MINUTE, row.version);
      }
    }
  }

  async #newKinds(row: Subscription) {
    if (!guidanceEnabled(this.host.env) || row.active_at === null || Date.now() >= row.created_at + 7*86_400_000) return;
    const spec = JSON.parse(row.spec) as SetterWatchSpec;
    if (!spec.requested) return;
    const pending = this.store.rows<{kind:WatchKind}>("SELECT kind FROM setter_setup_kinds WHERE version=? AND notice IS NULL ORDER BY kind",row.version);
    if (!pending.length) return;
    const keys = pending.map(({kind}) => `setter:${kind}` as const);
    const target = {tenant:this.store.scope().tenant, repo:spec.repo, id:spec.repoId, installation:spec.installation};
    const states = await registry(this.host.env).githubSetupFor(target,keys);
    const added = pending.map(r=>r.kind).filter(k => states[`setter:${k}`]?.state === "ready");
    if (!added.length || await this.#check(row) !== "yes" || this.#local(row) !== "yes") return;
    const idem = `watch-setter-notice:${row.version}:added:${added.join(",")}`;
    this.store.transaction(()=>{
      for (const k of added) this.store.sql.exec("UPDATE setter_setup_kinds SET notice=? WHERE version=? AND kind=?",idem,row.version,k);
      this.host.enqueue(idem,"setter-notice",{version:row.version,added},spec.dest);
    });
  }
}
