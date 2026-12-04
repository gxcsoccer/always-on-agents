import { recheckAndClaim } from "../connectors/github-prewrite";
import { stopped } from "./ci-controls";
import type { Env } from "../env";
import type { BrainStore } from "./store";
import {
  askCiPush,
  findCiQuestion,
  pristine,
  ciDecision,
  liveWriter,
  patchStanding,
  questionPlace,
  syncCiReplies,
  validCiPatch,
  type CiComment,
  type CiPatch,
  type CiQuestion,
  type CiTask,
} from "../connectors/github-ci-approval";
import { registry } from "../registry";

const wait = { state: "pending" as const, reason: "Waiting for approval of this proposal on the PR." };
const deny = { state: "deny" as const, reason: "This proposal cannot be pushed." };

export class CiPush {
  constructor(
    private db: BrainStore,
    private env: Env,
    private requestStands: (task: string) => Promise<boolean>,
  ) {}

  /** A delivery can change a proposal even while its REST/model readback is in progress. */
  comment(repoId: number, number: number, action: string, comment: CiComment, author: boolean) {
    this.db.transaction(() => {
      const p = this.db.rows("SELECT * FROM ci_proposals WHERE repo_id=? AND number=? AND state IN ('asking','open')", repoId, number)[0];
      if (!p) return;
      const q: CiQuestion | undefined = p.question ? JSON.parse(p.question) : undefined;
      if (q && comment.id === q.comment.id && action !== "created")
        this.db.sql.exec("UPDATE ci_proposals SET state='void',rev=rev+1 WHERE id=?", p.id);
      if (q && comment.id <= q.comment.id) return;
      const key = JSON.stringify([action, comment.id, comment.body, author]);
      if (
        this.db.rows(
          "INSERT OR IGNORE INTO ci_comments(proposal,key,action,comment,author) VALUES(?,?,?,?,?) RETURNING key",
          p.id,
          key,
          action,
          JSON.stringify(comment),
          author ? 1 : 0,
        ).length
      )
        this.db.sql.exec("UPDATE ci_proposals SET rev=rev+1,check_at=0 WHERE id=?", p.id);
    });
  }
  voidPull(id: number, number: number, head: string | null) {
    this.db.sql.exec(
      "UPDATE ci_proposals SET state='void',rev=rev+1 WHERE repo_id=? AND number=? AND state IN ('asking','open') AND old_sha IS NOT ?",
      id,
      number,
      head,
    );
  }
  async chatVeto(id: string, words: string, message: string) {
    const seen = this.db.rows("SELECT decision FROM ci_objections WHERE proposal=? AND message=?", id, message)[0]?.decision;
    if (seen && seen !== "pending") return seen === "veto";
    const row = this.db.rows("SELECT question FROM ci_proposals WHERE id=? AND state='open'", id)[0];
    if (!row || !row.question || !words || words.length > 4000) return false;
    const q = JSON.parse(row.question) as CiQuestion;
    this.db.transaction(() => {
      if (this.db.rows("INSERT OR IGNORE INTO ci_objections VALUES(?,?,'pending') RETURNING message", id, message).length)
        this.db.sql.exec("UPDATE ci_proposals SET rev=rev+1 WHERE id=?", id);
    });
    const answer = await ciDecision(this.env, q.comment.body, [], words);
    const decision = answer === "stop" ? "veto" : answer;
    return this.db.transaction(() => {
      this.db.sql.exec("UPDATE ci_objections SET decision=? WHERE proposal=? AND message=?", decision, id, message);
      return decision === "veto" && this.veto(id);
    });
  }
  veto(id: string) {
    return this.db.transaction(() => {
      const row = this.db.rows(
        "UPDATE ci_proposals SET state='veto',rev=rev+1 WHERE id=? AND state='open' RETURNING repo_id,number,old_sha",
        id,
      )[0];
      if (row)
        this.db.sql.exec(
          "UPDATE ci_cards SET due=?,state='veto',version=version+1 WHERE repo_id=? AND number=? AND head=?",
          Date.now(),
          row.repo_id,
          row.number,
          row.old_sha,
        );
      return Boolean(row);
    });
  }

  async hold(task: string, held: string, target: CiTask, patch: CiPatch, phase: "prepare" | "claim" | "legacy" = "legacy") {
    const { tenant, id: repo, kind } = this.db.scope();
    const binding = () => this.db.rows<{ value: string }>(
      `SELECT m.value FROM tasks t JOIN meta m ON m.key='ci_task:' || t.id
       WHERE t.id=? AND t.status NOT IN ('succeeded','failed','lost','cancelled')`, task,
    )[0]?.value;
    const recorded = binding();
    if (
      kind !== "repo" ||
      repo !== target.repo ||
      !recorded ||
      JSON.stringify(JSON.parse(recorded)) !== JSON.stringify(target) ||
      !validCiPatch(target, patch)
    )
      return deny;
    const workStands = async () => await this.requestStands(task) &&
      await this.env.TASKS.getByName(task).ciWriteStanding(held, target, patch).catch(() => false);
    const encoded = JSON.stringify(patch);
    const row = this.db.rows("SELECT * FROM ci_proposals WHERE task=? AND held=?", task, held)[0];
    if (row && !["open", "asking"].includes(row.state)) return deny;
    if (row && row.patch !== encoded) {
      this.db.sql.exec("UPDATE ci_proposals SET state='void',rev=rev+1 WHERE id=? AND state IN ('open','asking')", row.id);
      return deny;
    }
    if (phase === "claim" && row?.state !== "open") return deny;
    if (row && phase !== "claim" && row.check_at > Date.now()) return wait;
    const current = () =>
      binding() === recorded &&
      !stopped(this.db, target.repoId, target.number) &&
      this.db.rows(
        "SELECT 1 FROM ci_rounds WHERE repo_id=? AND epoch=? AND number=? AND head=? AND state='failed'",
        target.repoId,
        target.epoch,
        target.number,
        target.head,
      ).length > 0;
    if (!current()) return deny;
    const pendingControl = () => this.db.rows("SELECT 1 FROM ci_control_words WHERE repo_id=? AND number=? AND due IS NOT NULL", target.repoId, target.number).length > 0;
    if (pendingControl()) return wait;
    if (row && this.db.rows("SELECT 1 FROM ci_objections WHERE proposal=? AND decision='pending'", row.id).length) return wait;
    if (!row || row.state === "asking") {
      const id: string = row?.id ?? crypto.randomUUID();
      const at = row?.at ?? Date.now();
      const abandon = () => {
        this.db.sql.exec("UPDATE ci_proposals SET state='void',rev=rev+1 WHERE id=? AND state='asking'", id);
        return deny;
      };
      let credential: string;
      let sent: Awaited<ReturnType<typeof askCiPush>> = "uncertain";
      if (row) {
        this.db.sql.exec("UPDATE ci_proposals SET check_at=? WHERE id=? AND state='asking'", Date.now() + 15_000, id);
        const token = await patchStanding(this.env, tenant, target, patch);
        if (!token || !current()) return abandon();
        credential = token.token;
      } else {
        // The reservation belongs only to the invocation that inserted it. A replay only looks for the question.
        const ticket = await recheckAndClaim<string, string, typeof wait | typeof deny>({
          recheck: async () => {
            const granted = await patchStanding(this.env, tenant, target, patch, true);
            return granted && await workStands() ? { ok: granted.token } : { not: deny };
          },
          claim: credential => this.db.transaction(() => {
            if (!current()) return { not: deny };
            if (pendingControl()) return { not: wait };
            if (
              this.db.rows(
                "SELECT 1 FROM ci_proposals WHERE repo_id=? AND number=? AND old_sha=? AND state='claimed'",
                target.repoId,
                target.number,
                target.head,
              ).length
            )
              return { not: deny };
            if (this.db.rows("SELECT 1 FROM ci_proposals WHERE task=? AND held=?", task, held).length) return { not: wait };
            this.db.sql.exec(
              "UPDATE ci_proposals SET state='void',rev=rev+1 WHERE repo_id=? AND number=? AND state IN ('asking','open')",
              target.repoId,
              target.number,
            );
            this.db.sql.exec(
              "INSERT INTO ci_proposals(id,task,held,repo_id,number,old_sha,patch,state,at) VALUES(?,?,?,?,?,?,?,'asking',?)",
              id,
              task,
              held,
              target.repoId,
              target.number,
              target.head,
              encoded,
              at,
            );
            return { ok: credential };
          }),
        });
        if ("not" in ticket) return ticket.not;
        sent = await askCiPush(ticket.ok, target, patch, id);
        credential = ticket.ok;
      }
      if (sent === "refused") return abandon();
      const comment = sent === "uncertain" ? await findCiQuestion(this.env, credential, target, patch, id) : sent;
      if (!comment) return Date.now() - at > 60_000 ? abandon() : wait;
      if (!current()) return abandon();
      const q: CiQuestion = { id, task, target, patch, comment, at: Date.now() };
      this.db.transaction(() => {
        if (
          this.db.rows("UPDATE ci_proposals SET state='open',question=?,check_at=0 WHERE id=? AND state='asking' RETURNING id", JSON.stringify(q), id)
            .length
        )
          this.db.sql.exec(
            "UPDATE ci_cards SET due=?,state='approval',version=version+1 WHERE repo_id=? AND epoch=? AND number=? AND head=?",
            Date.now(),
            target.repoId,
            target.epoch,
            target.number,
            target.head,
          );
      });
      return wait;
    }
    this.db.sql.exec("UPDATE ci_proposals SET check_at=? WHERE id=?", Date.now() + 15_000, row.id);
    const q = JSON.parse(row.question) as CiQuestion;
    const revisions = this.db.rows("SELECT * FROM ci_comments WHERE proposal=? ORDER BY rowid", q.id);
    if (!revisions.length) return wait;
    const token = await patchStanding(this.env, tenant, target, patch);
    if (!token || !current()) return deny;
    const signed: Record<string, CiComment> = {};
    const changed = new Set<number>();
    // A veto received before an edit/deletion still stands. Edits cannot create approval.
    for (const revision of revisions) {
      const c = JSON.parse(revision.comment) as CiComment;
      if (c.id <= q.comment.id || c.bot || c.url.toLowerCase() !== questionPlace(target).toLowerCase()) continue;
      if (revision.action !== "created") changed.add(c.id);
      if (revision.action === "created" && revision.author) signed[c.id] = c;
      if (!revision.author || revision.action === "deleted") continue;
      const writer = await liveWriter(token.token, repo, c.login, c.account);
      if (writer === "unknown") return wait;
      if (
        (writer || (await registry(this.env).resolveIdentity(tenant, "github", String(c.account)))) &&
        ["veto", "stop"].includes(await ciDecision(this.env, q.comment.body, [], c.body))
      ) {
        this.veto(q.id);
        return deny;
      }
    }
    for (const id of changed) delete signed[id];
    const resume = this.db.rows(
      "SELECT comment_id FROM ci_stops WHERE repo_id=? AND number=? AND stopped=0",
      target.repoId,
      target.number,
    )[0];
    const found = await syncCiReplies(this.env, tenant, token.token, q, signed, resume?.comment_id);
    if (found.state === "veto" || found.state === "invalid") {
      this.veto(q.id);
      return deny;
    }
    if (found.state !== "approved") return wait;
    const allow = { state: "allow" as const, reason: "The PR writer approved this exact patch." };
    if (phase === "prepare") return allow;
    const result = await recheckAndClaim<void, typeof allow, typeof wait>({
      recheck: async () => {
        const [standing, question, approval, writer] = await Promise.all([
          patchStanding(this.env, tenant, target, patch, true),
          pristine(token.token, target, q.comment),
          pristine(token.token, target, found.approval),
          liveWriter(token.token, repo, found.approval.login, found.approval.account),
        ]);
        return standing && question && approval && writer === true && await workStands() ? { ok: undefined } : { not: wait };
      },
      claim: () => this.db.transaction(() => {
        if (!current() || pendingControl()) return { not: wait };
        const claimed = this.db.rows(
          "UPDATE ci_proposals SET state='claimed',approved_by=?,rev=rev+1 WHERE id=? AND rev=? AND state='open' RETURNING id",
          found.approval.account, q.id, row.rev,
        );
        return claimed.length ? { ok: allow } : { not: wait };
      }),
    });
    return "not" in result ? result.not : result.ok;
  }
}
