import type { Env } from "../env";
import type { BrainStore } from "./store";
import { ciDecision, liveWriter, pristine, type CiComment, type CiTask } from "../connectors/github-ci-approval";
import { githubTokenFor } from "../connectors/github-app";
import { ciRepairRollout } from "../connectors/github-ci-config";
import { registry } from "../registry";
import { hex } from "../connectors/github-grant";

export const stopped = (db: BrainStore, id: number, n: number) =>
  db.rows("SELECT stopped FROM ci_stops WHERE repo_id=? AND number=?", id, n)[0]?.stopped === 1;
export async function keepCiControl(db: BrainStore, id: number, n: number, action: string, c: CiComment, author: boolean) {
  if (c.bot || !author || action === "deleted" || !c.body) return false;
  const key = await hex(JSON.stringify([id, n, c.id, action, c.body]));
  return (
    db.rows(
      "INSERT OR IGNORE INTO ci_control_words(key,repo_id,number,action,word,due) VALUES(?,?,?,?,?,?) RETURNING key",
      key,
      id,
      n,
      action,
      JSON.stringify(c),
      Date.now(),
    ).length > 0
  );
}
export async function settleCiControls(db: BrainStore, env: Env, now: number) {
  const r = db.rows("SELECT * FROM ci_control_words WHERE due<=? ORDER BY due,rowid LIMIT 1", now)[0];
  if (!r) return;
  db.sql.exec("UPDATE ci_control_words SET due=? WHERE key=?", now + 60_000, r.key);
  const { tenant, id: repo } = db.scope(),
    c = JSON.parse(r.word) as CiComment;
  const done = () => db.sql.exec("UPDATE ci_control_words SET due=NULL,word='' WHERE key=?", r.key);
  const mode = ciRepairRollout(env, tenant, repo, r.repo_id);
  if (!mode || c.url.toLowerCase() !== ("https://api.github.com/repos/" + repo + "/issues/" + r.number).toLowerCase()) {
    done();
    return;
  }
  const read = await githubTokenFor(env, tenant, repo, "pulls", undefined, r.repo_id);
  if (!read?.installation) return;
  const writes = await liveWriter(read.token, repo, c.login, c.account);
  if (writes === "unknown") return;
  if (!writes && !(await registry(env).resolveIdentity(tenant, "github", String(c.account)))) {
    done();
    return;
  }
  const d = await ciDecision(env, "Does the author explicitly ask to stop or resume CI follow-up of this PR?", [], c.body);
  const resume =
    d === "resume" && writes && r.action === "created" && (await pristine(read.token, { repo, number: r.number } as CiTask, c));
  db.transaction(() => {
    if (d === "stop" || resume) {
      const applied = db.rows(
        `INSERT INTO ci_stops(repo_id,number,stopped,comment_id) VALUES(?,?,?,?)
        ON CONFLICT(repo_id,number) DO UPDATE SET stopped=excluded.stopped,comment_id=excluded.comment_id
        WHERE excluded.comment_id>ci_stops.comment_id OR (excluded.comment_id=ci_stops.comment_id AND excluded.stopped=1) RETURNING stopped`,
        r.repo_id,
        r.number,
        d === "stop" ? 1 : 0,
        c.id,
      );
      if (applied.length && d === "stop") {
        db.sql.exec(
          "UPDATE ci_proposals SET state='veto',rev=rev+1 WHERE repo_id=? AND number=? AND state IN ('open','asking')",
          r.repo_id,
          r.number,
        );
        db.sql.exec("UPDATE ci_cards SET due=NULL WHERE repo_id=? AND number=?", r.repo_id, r.number);
      }
      if (applied.length) {
        const address = JSON.stringify({ connector: "github", address: { repo, number: String(r.number) } });
        db.sql.exec(
          "INSERT OR IGNORE INTO outbox(idem,target,text,next_at,created_at) VALUES(?,?,?,?,?)",
          "ci-control:" + r.key,
          address,
          d === "stop" ? "已停止这个 PR 的 CI 跟进。" : "已恢复这个 PR 的 CI 跟进。",
          now,
          now,
        );
      }
    }
    done();
  });
}
