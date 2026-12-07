/** The Brain's tables. All of them live in one Durable Object's SQLite, so one scope = one database. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Every trigger lands here first. (source, source_id) is the dedupe key.
CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  session_key TEXT NOT NULL,
  principal TEXT NOT NULL,
  text TEXT,
  data TEXT,
  reply_to TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | claimed | done | dead | dropped (by an operator, or superseded: see InboundEvent.supersedes)
  run_id TEXT,
  received_at INTEGER NOT NULL,
  UNIQUE (source, source_id)
);
CREATE INDEX IF NOT EXISTS inbox_status ON inbox (status, id);

CREATE TABLE IF NOT EXISTS connector_once_approvals (
  scope TEXT NOT NULL, gate TEXT NOT NULL, approval_call TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(scope,gate)
);
CREATE TABLE IF NOT EXISTS github_low_questions (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL, prompt TEXT NOT NULL, person TEXT NOT NULL, session TEXT NOT NULL,
  app TEXT NOT NULL, org TEXT NOT NULL, expires INTEGER NOT NULL, decision TEXT, event TEXT, digest TEXT, decided INTEGER
);
CREATE INDEX IF NOT EXISTS github_low_question_expiry ON github_low_questions(expires);
-- The repository owns the immutable proposal and the single execution claim.
CREATE TABLE IF NOT EXISTS github_operations (
  id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, number INTEGER NOT NULL, proposal TEXT NOT NULL,
  phase TEXT NOT NULL, created INTEGER NOT NULL, expires INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
  winner TEXT, github_question TEXT, question_started INTEGER NOT NULL DEFAULT 0, result TEXT
);
CREATE INDEX IF NOT EXISTS github_operations_place ON github_operations(repo_id, number, phase, expires);
CREATE TABLE IF NOT EXISTS github_operation_origins (id TEXT PRIMARY KEY, proposal TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS github_operation_jobs (
  id TEXT PRIMARY KEY, due INTEGER NOT NULL, nonce TEXT, ticket TEXT, result TEXT, delivered INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS github_operation_locks (target TEXT PRIMARY KEY, request TEXT NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS github_operation_inputs (
  request TEXT NOT NULL, event TEXT NOT NULL, state TEXT NOT NULL, evidence TEXT, PRIMARY KEY(request, event)
);
-- A filed text is interpreted after its connector ACK. A crash retries from the original evidence.
CREATE TABLE IF NOT EXISTS github_operation_word_work (
  request TEXT NOT NULL, event TEXT NOT NULL, due INTEGER NOT NULL, result TEXT, PRIMARY KEY(request,event)
);
CREATE INDEX IF NOT EXISTS github_word_due ON github_operation_word_work(due);
CREATE TABLE IF NOT EXISTS github_operation_chat_closed (request TEXT PRIMARY KEY);
CREATE TABLE IF NOT EXISTS github_operation_word_delivery (
  request TEXT NOT NULL, event TEXT NOT NULL, unthreaded INTEGER NOT NULL, ordinary TEXT, PRIMARY KEY(request,event)
);
-- Only the originating conversation owns the address and outbox receipt of its card.
CREATE TABLE IF NOT EXISTS github_operation_words (
  request TEXT NOT NULL, event TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(request,event)
);
CREATE TABLE IF NOT EXISTS github_operation_chats (
  id TEXT PRIMARY KEY, repo_brain TEXT NOT NULL, session TEXT NOT NULL, person TEXT NOT NULL,
  app TEXT NOT NULL, org TEXT NOT NULL, expires INTEGER NOT NULL, reminded INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  session_key TEXT NOT NULL UNIQUE,
  target TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- The transcript, as model input items. A run can always be resumed from here.
CREATE TABLE IF NOT EXISTS items (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  item TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,                      -- running | done | failed
  entries INTEGER NOT NULL DEFAULT 0,        -- how many times execution (re)started
  steps INTEGER NOT NULL DEFAULT 0,          -- model calls made
  retry_at INTEGER,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT
);

CREATE TABLE IF NOT EXISTS memory (path TEXT PRIMARY KEY, content TEXT NOT NULL, updated_at INTEGER NOT NULL);

-- A timer never runs the agent. When due it becomes an inbox event.
CREATE TABLE IF NOT EXISTS timers (
  id TEXT PRIMARY KEY,
  due_at INTEGER NOT NULL,
  every_s INTEGER,
  session_key TEXT NOT NULL,
  note TEXT NOT NULL,
  data TEXT,
  status TEXT NOT NULL DEFAULT 'active',     -- active | done | cancelled
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS timers_due ON timers (status, due_at);

-- Work handed to a worker agent. op_id is the tool call that created it, so a retry finds the same row.
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  op_id TEXT NOT NULL UNIQUE,
  worker TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  session_key TEXT NOT NULL,
  requested_by TEXT,
  status TEXT NOT NULL,                      -- dispatching | unconfirmed | running | needs_input | succeeded | failed | lost | cancelled
  pending TEXT,
  last_progress TEXT,
  result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_events (
  task_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  body TEXT,
  at INTEGER NOT NULL,
  PRIMARY KEY (task_id, seq)
);

-- Messages to deliver. Written by a run, delivered separately, retried until sent or dead.
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idem TEXT NOT NULL UNIQUE,
  run_id TEXT,
  target TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',    -- pending | sent | dead
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT
);
CREATE INDEX IF NOT EXISTS outbox_status ON outbox (status, next_at);
`;

// Install before step 60 erases the old answer, and on stores already past that step in case a
// rolled-back Worker leaves another old-format answer. Only a new transition earns a notice.
const legacyReminderNotice = `
CREATE TRIGGER IF NOT EXISTS withheld_one_shot_notice AFTER UPDATE OF status ON outbox
WHEN OLD.status IN ('draft','pending') AND NEW.status IN ('void','unverified') AND NEW.text = ''
  AND OLD.guard LIKE '%"delegation|%' AND OLD.guard NOT LIKE '%"basis|%'
  AND OLD.run_id IS NOT NULL AND OLD.ask IS NULL AND OLD.review IS NULL AND OLD.interaction IS NULL
BEGIN
  INSERT INTO outbox(idem, target, text, next_at, created_at)
  SELECT 'withheld:' || OLD.run_id, place.target,
    CASE WHEN timer.note GLOB '*[一-鿿]*' THEN
      CASE NEW.status WHEN 'unverified' THEN '无法确认这次提醒的答复是否送达。如仍需要，请再问一次。'
        ELSE '这次提醒的答复已被拦下。' END
    ELSE
      CASE NEW.status WHEN 'unverified' THEN 'Delivery of this reminder’s answer could not be confirmed. Please ask again if needed.'
        ELSE 'This reminder’s answer was withheld.' END
    END, 0, unixepoch() * 1000
  FROM inbox AS firing
  JOIN timers AS timer ON timer.id = json_extract(CASE WHEN json_valid(firing.principal) THEN firing.principal END, '$.id')
    AND firing.source_id = timer.id || ':' || timer.due_at AND firing.session_key = timer.session_key
  JOIN timer_where AS place ON place.timer_id = timer.id AND place.target = OLD.target
  WHERE firing.run_id = OLD.run_id AND firing.source = 'timer' AND firing.kind = 'timer'
    AND timer.status = 'done' AND timer.every_s IS NULL
    AND (timer.session_key = 'chat' OR timer.session_key GLOB 'thread:?*')
    AND CASE WHEN json_valid(place.target) THEN
      json_extract(place.target, '$.connector') = 'feishu' AND json_type(place.target, '$.address.app_id') = 'text'
      AND json_type(place.target, '$.address.chat_id') = 'text' AND json_extract(place.target, '$.address.open_id') IS NULL
      AND json_extract(place.target, '$.address.visible_to') IS NULL END
    AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(OLD.guard) THEN OLD.guard END) AS g
      WHERE g.type = 'object' AND json_extract(g.value, '$.connector') = 'brain'
        AND json_extract(g.value, '$.condition') = 'delegation|' || timer.id || '|' ||
          json_extract(CASE WHEN json_valid(timer.delegation) THEN timer.delegation END, '$.created_at'))
  -- A firing can have more than one outbox row. One uncertain attempt takes precedence over
  -- a definite non-delivery, while it is still possible to change the pending notice.
  ON CONFLICT(idem) DO UPDATE SET text = excluded.text
    WHERE NEW.status = 'unverified' AND outbox.status = 'pending' AND outbox.started = 0 AND outbox.target = excluded.target;
END;`;

/**
 * Later changes, applied in order and recorded, so a Brain created by an older deploy catches up
 * the first time it wakes. Never edit an entry that has shipped; add a new one.
 */
export const MIGRATIONS: string[] = [
  // 1: mark user turns so the transcript window can be cut at a turn boundary without parsing JSON.
  `ALTER TABLE items ADD COLUMN is_user INTEGER NOT NULL DEFAULT 0;
   UPDATE items SET is_user = 1 WHERE json_extract(item, '$.role') = 'user';`,
  // 2: the decision being passed to a task, recorded before the worker is called.
  `ALTER TABLE tasks ADD COLUMN answering TEXT;`,
  // 3: an append-only record of decisions and their authors: who asked for work, who approved what.
  `CREATE TABLE audit (
     id INTEGER PRIMARY KEY AUTOINCREMENT,
     at INTEGER NOT NULL,
     actor TEXT NOT NULL,
     action TEXT NOT NULL,
     detail TEXT
   );`,
  // 4: the current revision of things people wrote that can be edited or deleted after the fact.
  `CREATE TABLE revisions (subject TEXT PRIMARY KEY, revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);`,
  // 5: which text holds that revision, so two revisions with the same timestamp are told apart.
  `ALTER TABLE revisions ADD COLUMN holder TEXT NOT NULL DEFAULT '';`,
  // 6: where a delivered message lives and what it said, when others can change it afterwards.
  `ALTER TABLE outbox ADD COLUMN receipt TEXT;`,
  // 7: what an approval question is about, in parts, for connectors that show more than text.
  `ALTER TABLE outbox ADD COLUMN ask TEXT;`,
  // 8: every code ever given to a question here, so none is given twice.
  `CREATE TABLE used_codes (code TEXT PRIMARY KEY, used_at INTEGER NOT NULL);`,
  // 9: how a question ended, kept with the question so it holds whenever its delivery completes.
  `ALTER TABLE outbox ADD COLUMN closed TEXT;`,
  // 10: set before the first attempt to deliver, so an attempt whose outcome was never heard is known of.
  `ALTER TABLE outbox ADD COLUMN started INTEGER NOT NULL DEFAULT 0;`,
  // 11: questions that were waiting to be delivered when the marker was introduced may already have
  // been attempted, whatever their failure count says (an instance can die between sending and
  // recording). They are all taken as begun: the cost of being wrong is one redundant delivery
  // under the same id, against a card left open.
  `UPDATE outbox SET started = 1 WHERE status = 'pending' AND ask IS NOT NULL;`,
  // 12: an account that is not linked to a tenant user used to be recognised by the form of its
  // id; it is now marked as such by the connector. Mark the ones already stored. GLOB, because the
  // old test was case-sensitive and LIKE is not.
  `UPDATE inbox SET principal = json_set(principal, '$.unlinked', json('true'))
     WHERE source = 'github' AND json_extract(principal, '$.kind') = 'human' AND json_extract(principal, '$.id') GLOB 'github:*';`,
  // 13: questions that stopped being waited on while an answer to them was unconfirmed. How each
  // ended is asked of the worker rather than guessed.
  `CREATE TABLE unsettled (ask TEXT PRIMARY KEY, task_id TEXT NOT NULL, question_id TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL);`,
  // 14: a code review's parts, for connectors that can attach comments to lines.
  `ALTER TABLE outbox ADD COLUMN review TEXT;`,
  // 15: 1 on what a connector tool returned, while its run is under way; 2 on the note that
  // replaces everything such a run produced, once the run has ended.
  `ALTER TABLE items ADD COLUMN outside INTEGER NOT NULL DEFAULT 0;`,
  // 16: a message written in a run that read outside text is blanked once it has been delivered.
  `ALTER TABLE outbox ADD COLUMN private INTEGER NOT NULL DEFAULT 0;`,
  // 17, 18: the lookups made for every run and every tool call.
  `CREATE INDEX items_outside ON items (run_id) WHERE outside = 1;`,
  `CREATE INDEX inbox_run ON inbox (run_id, id);`,
  // 19: requests that could not be carried out yet and are carried on when a condition holds.
  // `id` is the tool call that was told to wait, and stays the name of the request.
  `CREATE TABLE continuations (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     events TEXT NOT NULL,                      -- {said, recent}: inbox ids of the person's messages it rests on
     connector TEXT NOT NULL,
     tool TEXT NOT NULL,
     args TEXT NOT NULL,
     target TEXT NOT NULL,                      -- where its answer goes: as it was when asked
     subject TEXT NOT NULL,
     condition TEXT NOT NULL,
     generation INTEGER NOT NULL,
     interaction TEXT NOT NULL,
     until INTEGER NOT NULL,
     status TEXT NOT NULL,                      -- waiting | resuming | answering | done | failed | cancelled | expired | void
     run_id TEXT,
     call_id TEXT,                              -- the call the continuing run makes in its place
     claimed_at INTEGER,
     check_at INTEGER,                          -- when its condition is next asked about, if its owner could not be asked
     created_at INTEGER NOT NULL,
     ended_at INTEGER,
     why TEXT
   );
   CREATE INDEX continuations_open ON continuations (status, until);`,
  // 20: a message that may only go out while a request still stands, or that shows something to
  // act on; when a message was first tried, to know when a repeat would no longer be dropped; and
  // whether any attempt ended without the outside system saying that nothing was posted. Messages
  // already begun when this is introduced are taken as begun when written and as uncertain: they
  // get no fresh window in which to be repeated.
  `ALTER TABLE outbox ADD COLUMN continuation TEXT;
   ALTER TABLE outbox ADD COLUMN interaction TEXT;
   ALTER TABLE outbox ADD COLUMN first_attempt_at INTEGER;
   ALTER TABLE outbox ADD COLUMN uncertain INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE outbox ADD COLUMN unasked INTEGER NOT NULL DEFAULT 0;
   UPDATE outbox SET first_attempt_at = created_at, uncertain = 1 WHERE started = 1 AND status = 'pending' AND ask IS NULL;`,
  // 21: answers that were delivered to a person about one thing read for them, kept for a short
  // while so that a follow-up can be answered: what was said, what it was read from and on whose
  // request, and a fingerprint of what the source said then. `outbox.source` carries the same
  // from the run that read to the moment of delivery. `outbox.guard` is what a message written
  // after reading may only go out under: the conditions its sources were read under, and a time.
  `CREATE TABLE answers (
     id TEXT PRIMARY KEY,
     session_id TEXT NOT NULL,
     outbox_id INTEGER NOT NULL,
     subject TEXT NOT NULL,
     target TEXT NOT NULL,
     connector TEXT NOT NULL,
     sources TEXT NOT NULL,                     -- every thing it was read from: the call to read it again, what it resolved to, its fingerprint then
     quotes TEXT NOT NULL,                      -- the sentences the answer said it rested on, each found word for word in what was read
     text TEXT NOT NULL,
     expires_at INTEGER NOT NULL,
     created_at INTEGER NOT NULL
   );
   ALTER TABLE outbox ADD COLUMN source TEXT;
   ALTER TABLE outbox ADD COLUMN guard TEXT;`,
  // 22: answers are no longer kept apart for follow-ups, and reopen_answer is gone (see
  // docs/design/follow-up-history.zh-CN.md). What was under way on that footing is closed with
  // what is true of it. A follow-up whose answer was being sent with no word back may have
  // reached the person: it ends as unverified, and its answer is not sent again. Any other open
  // follow-up ends as void, and its answer, not yet handed over, is not sent. A message tied to
  // a reopened answer (its guard has `until`) is not sent either. A run still under way that
  // reopened one is stopped by its guards (Requests.guards takes such a read as retired). The
  // sources once copied onto queued messages are removed; nothing kept is turned into anything else.
  `UPDATE continuations SET status = CASE WHEN status = 'answering' AND EXISTS (SELECT 1 FROM outbox o WHERE o.continuation = continuations.id AND o.started = 1 AND o.uncertain = 1 AND o.status IN ('pending', 'draft')) THEN 'unverified' ELSE 'void' END,
       why = 'follow-ups on kept answers were retired', ended_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
     WHERE tool = 'reopen_answer' AND status IN ('waiting', 'resuming', 'answering');
   UPDATE outbox SET status = CASE WHEN started = 1 AND uncertain = 1 THEN 'unverified' ELSE 'void' END, text = '', review = NULL, error = NULL, guard = NULL
     WHERE status IN ('pending', 'draft')
       AND (continuation IN (SELECT id FROM continuations WHERE tool = 'reopen_answer' AND why = 'follow-ups on kept answers were retired')
            OR EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(outbox.guard) THEN outbox.guard ELSE '[]' END) WHERE json_extract(value, '$.until') IS NOT NULL));
   UPDATE outbox SET source = NULL WHERE source IS NOT NULL;
   DELETE FROM meta WHERE key LIKE 'quotes:%';
   DROP TABLE answers;`,
  // 23: what the agent actually said to a person in their private conversation: the words of each
  // of its own messages as they were delivered, kept with the conversation's history rather than
  // with the outbox row, and what the run had read by the time the message was written.
  // `outbox.reads` carries the latter from when the message is written to when it is delivered.
  // `outbox.authored` says the words are the agent's own (written by the model), not the system's.
  `CREATE TABLE said (
     outbox_id INTEGER PRIMARY KEY,
     run_id TEXT,
     session_id TEXT NOT NULL,
     text TEXT NOT NULL,
     sent_at INTEGER NOT NULL,
     receipt_subject TEXT,
     reads TEXT NOT NULL DEFAULT '[]'
   );
   CREATE INDEX said_receipt ON said (receipt_subject);
   CREATE INDEX said_run ON said (run_id);
   ALTER TABLE outbox ADD COLUMN reads TEXT;
   ALTER TABLE outbox ADD COLUMN authored INTEGER NOT NULL DEFAULT 0;`,
  // 24: the encoding a message was first sent with, fixed at its first attempt so that a retry
  // sends the very same thing under the same idempotency key. A row whose sending began before
  // this existed was sent with the earlier encoding (0).
  `ALTER TABLE outbox ADD COLUMN wire INTEGER;`,
  // 25: the mark a channel put on a person's message to say it arrived (a reaction's id, say),
  // kept until it has been taken off again once the message was dealt with, and when to try that next.
  `ALTER TABLE inbox ADD COLUMN mark TEXT;
   ALTER TABLE inbox ADD COLUMN mark_attempts INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE inbox ADD COLUMN mark_next_at INTEGER;
   CREATE INDEX inbox_mark ON inbox (status, mark_next_at) WHERE mark IS NOT NULL;`,
  // 26: whose request a waiting request is. Where several people share a conversation, each
  // person's requests are listed, called off and answered apart from everyone else's. Those kept
  // before this are given the writer of the first message they rest on, where it is still on record.
  // A "which one?" already put to a person is carried over to that person, with what it asked
  // about and whether it has been answered. Whose it was is taken from the requests it asked
  // about and from whoever wrote the message that answered it, where all that is on record
  // agrees on one person; where it does not, or says nothing, the question is dropped.
  `ALTER TABLE continuations ADD COLUMN person TEXT;
   UPDATE continuations SET person = (SELECT json_extract(i.principal, '$.id') FROM inbox i WHERE i.id = json_extract(continuations.events, '$.said[0]'));
   INSERT OR IGNORE INTO meta (key, value)
     SELECT m.key || ':' || who.person, m.value FROM meta m JOIN (
       SELECT key, MIN(person) AS person FROM (
         SELECT m2.key AS key, c.person AS person FROM meta m2, json_each(m2.value, '$.ids') j JOIN continuations c ON c.id = j.value WHERE m2.key LIKE 'asked_which:%'
         UNION
         SELECT m3.key, json_extract(i.principal, '$.id') FROM meta m3 JOIN inbox i ON i.id = json_extract(m3.value, '$.chose') WHERE m3.key LIKE 'asked_which:%'
       ) WHERE person IS NOT NULL GROUP BY key HAVING COUNT(DISTINCT person) = 1
     ) who ON who.key = m.key
     WHERE m.key NOT LIKE 'asked_which:%:%';
   DELETE FROM meta WHERE key LIKE 'asked_which:%' AND key NOT LIKE 'asked_which:%:%';`,
  // 27: whether a request's way in was put before the person directly, somewhere else than the
  // request was made. The conversation is then told how that went (see Requests.shown).
  `ALTER TABLE continuations ADD COLUMN direct INTEGER NOT NULL DEFAULT 0;`,
  // 28: a run one of its tools has closed: "settled" (the tool ended the matter itself; nothing
  // more is done in the run) or "waited" (a call of it has to wait; it can only reply and read again).
  `ALTER TABLE runs ADD COLUMN closed TEXT;`,
  // 29: whom an answer was written for: the person the run that wrote it acted for, or whose
  // request it carried on. What it was written from counts, later, only for that same person.
  `ALTER TABLE said ADD COLUMN person TEXT;`,
  // 30: every piece of work handed to a worker, whichever worker: one row under the id the work
  // has where it is carried out (a task's id; the id of the request a connector's tool keeps).
  // An index beside what each worker keeps for itself, which stays where it is. Written, and not
  // read by anything yet: see docs/design/workers.zh-CN.md, step 2. Tasks under way are given
  // their row here; anything else under way gets one when something is next said of it.
  `CREATE TABLE IF NOT EXISTS work (
     id TEXT PRIMARY KEY,
     worker TEXT NOT NULL,
     session_key TEXT NOT NULL,
     person TEXT,
     state TEXT NOT NULL,                     -- open | done | failed | cancelled | expired | void | unknown
     condition TEXT,
     generation INTEGER,
     created_at INTEGER NOT NULL,
     updated_at INTEGER NOT NULL
   );
   CREATE INDEX IF NOT EXISTS work_session ON work (session_key, created_at);
   INSERT OR IGNORE INTO work (id, worker, session_key, person, state, created_at, updated_at)
     SELECT id, worker, session_key, requested_by, 'open', created_at, updated_at FROM tasks WHERE status IN ('dispatching', 'running', 'needs_input');`,
  // 31: whether a piece of work was handed over to its worker, or may have been, as whoever
  // carries it out says: stopping one that was is only to stop waiting for it here.
  `ALTER TABLE work ADD COLUMN handed INTEGER NOT NULL DEFAULT 0;`,
  // 32: tasks whose start was not answered, each to be asked about until it is known whether
  // the worker has it (see Tasks.settle).
  `CREATE TABLE IF NOT EXISTS unconfirmed (
     task_id TEXT PRIMARY KEY,
     attempts INTEGER NOT NULL DEFAULT 0,
     next_at INTEGER NOT NULL
   );`,
  // 33: how far a task may go (how long it may run, how often it may ask the model), fixed as
  // the task is written: its worker, its place with the tenant and its watchdog all go by this.
  // (A table of its own, so that this step can be gone through again without harm.)
  `CREATE TABLE IF NOT EXISTS task_bounds (task_id TEXT PRIMARY KEY, bounds TEXT NOT NULL);`,
  // 34: the earlier task a task goes on from, written with the task once that was found to be
  // allowed: a start made again goes by this, not by what the call says the second time.
  `CREATE TABLE IF NOT EXISTS task_follows (task_id TEXT PRIMARY KEY, from_id TEXT NOT NULL);`,
  // 35: a task put after one that has not ended yet, until it runs: what its worker is to be given,
  // when it was let through to be started (nothing before that), and when to look at it next.
  `CREATE TABLE IF NOT EXISTS task_queued (task_id TEXT PRIMARY KEY, options TEXT NOT NULL, started_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, lease TEXT);`,
  // 36: places with the tenant that are to be given back and were not yet known to have been: tried
  // again by the task's id, so that giving one back never has to be waited for where others wait behind it.
  `CREATE TABLE IF NOT EXISTS task_releases (task_id TEXT PRIMARY KEY, next_at INTEGER NOT NULL, lease TEXT);`,
  // 37: what became of each thing said to work under way, by the call that said it: written as
  // `sent` before the worker is asked, so that a call made again after an answer was lost is not
  // told that nothing was added when something was.
  `CREATE TABLE IF NOT EXISTS task_notes (call_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL);`,
  // 38: what a person's request said was to be done for them once a task it handed over has
  // ended well, written when the task is handed over (before anything is read from outside):
  // which of a connector's tools, and the person's own messages the request was made in
  // (`events`: { said, recent }, inbox ids, as a request that waits keeps them). `request` is
  // the run that handed the task over: every task of that run is of the one request. And the
  // one thing a request has had done in the person's name, claimed before it is done.
  // `task_on`: what a task was given to work on, as the Brain gave it; one that goes on from
  // another is given none and works on what that one did, so it is taken from that one.
  // `repository`: the same, of the task something was to follow. Of the one thing
  // done: which tool and a digest of what it was called with (never the words themselves), and,
  // `sending`, set in the one step that lets it be sent (after which taking it back is too late and
  // is told so), and `result`, set once it has had its end, so that it is not done again.
  `CREATE TABLE IF NOT EXISTS task_then (task_id TEXT PRIMARY KEY, request TEXT NOT NULL, tools TEXT NOT NULL, events TEXT NOT NULL, repository TEXT, withdrawn INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS request_acts (request TEXT PRIMARY KEY, tool TEXT NOT NULL, digest TEXT NOT NULL, sending INTEGER NOT NULL DEFAULT 0, result TEXT, at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS task_on (task_id TEXT PRIMARY KEY, repository TEXT NOT NULL);`,
  // 39: who a message reminds (their ids, fixed when it is kept, so that every attempt at
  // sending it reminds the same people); who asked for a task, whom they named and where, kept with it;
  // whom a drafted answer is to remind, until it is let go; and that a person was reminded of a
  // thing (the message, the task, one firing of a timer), so that they are not reminded of it twice.
  // (Beside the outbox and the tasks, by their keys, as the other things added to tasks are.)
  `CREATE TABLE IF NOT EXISTS outbox_reminds (idem TEXT PRIMARY KEY, mention TEXT, notify TEXT);
   CREATE TABLE IF NOT EXISTS task_asked (task_id TEXT PRIMARY KEY, asked TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS reminded (event TEXT NOT NULL, person TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (event, person));`,
  // 40: a conversation's record read back by time (see History): what people wrote there, and what the agent said there.
  `CREATE INDEX IF NOT EXISTS inbox_session ON inbox (session_key, received_at);
   CREATE INDEX IF NOT EXISTS said_session ON said (session_id, sent_at);`,
  // 41: beside a message that reminds people, the name the one who asked wrote for some of them
  // (by their ids): where the message's own words name the person, a channel puts its mention there.
  `CREATE TABLE IF NOT EXISTS outbox_names (idem TEXT PRIMARY KEY, names TEXT NOT NULL);`,
  // 42: what a task's worker bound it to when it looked at it before it was written (see
  // Worker.prepareStart): the worker's own record, kept as it was given and handed back when the
  // task is started, with the options it was asked with then (one that is bound is started with
  // those, however its call is made again). Beside the task, by its id, as the other things added to tasks are.
  `CREATE TABLE IF NOT EXISTS task_lends (task_id TEXT PRIMARY KEY, record TEXT NOT NULL, options TEXT NOT NULL);`,
  // Of the things of which only the latest state means anything (see InboundEvent.supersedes):
  // which state was the latest heard of under each key, and when by its source's clock. One row a
  // key, kept apart from the events themselves, whose words are not kept as long.
  `CREATE TABLE IF NOT EXISTS latest_states (source TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, void INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (source, key));`,
  // Messages that said "approve" to a push and were not taken, because whoever wrote them could
  // not be shown to be allowed to write to the repository: they are not taken later either.
  `CREATE TABLE IF NOT EXISTS approvals_void (event_id INTEGER PRIMARY KEY, task_id TEXT NOT NULL, at INTEGER NOT NULL);`,
  // Whether what a task was bound to is the conversation's (see Prepared's "shared"), not lent to the one who asked.
  `CREATE TABLE IF NOT EXISTS task_lends_shared (task_id TEXT PRIMARY KEY);`,
  // NULL means the old delivery did not record whether it rested on a grant. Keep its
  // receipt for navigation. Only confirmed, unrestricted group deliveries supply reusable words.
  `ALTER TABLE said ADD COLUMN restricted INTEGER;
   ALTER TABLE said ADD COLUMN target TEXT;
   ALTER TABLE said ADD COLUMN in_reply_to TEXT;
   INSERT OR REPLACE INTO meta(key,value) SELECT 'legacy_delivery_through', CAST(coalesce(max(id),0) AS TEXT) FROM outbox;
   UPDATE said SET target = (SELECT target FROM outbox WHERE outbox.id = said.outbox_id AND status = 'sent');
   UPDATE said SET in_reply_to = 'feishu:message:' || json_extract(target, '$.address.message_id')
     WHERE json_extract(target, '$.connector') = 'feishu' AND json_type(target, '$.address.message_id') = 'text'
       AND json_extract(target, '$.address.thread') IS NOT '1' AND json_extract(target, '$.address.open_id') IS NULL
       AND json_extract(target, '$.address.visible_to') IS NULL;
   CREATE INDEX said_parent ON said(session_id, in_reply_to, outbox_id);
   -- Older topic addresses have no thread_id. Keep their receipts in said, but never infer the
   -- topic from the session's latest target: the delivery may have used a fallback address.
   CREATE VIEW group_answers AS
     SELECT a.outbox_id, a.run_id, a.session_id, a.sent_at, a.receipt_subject, a.reads, a.person, a.target, a.in_reply_to, a.restricted,
       CASE WHEN a.restricted = 0 THEN a.text
            ELSE '[An answer was delivered here. Read the source again under current access for its contents.]' END AS text
     FROM said a JOIN sessions s ON s.id = a.session_id
     WHERE json_extract(a.target, '$.address.visible_to') IS NULL AND json_extract(a.target, '$.address.open_id') IS NULL
       AND json_extract(a.target, '$.connector') = json_extract(s.target, '$.connector')
       AND json_type(a.target, '$.address') = 'object' AND json_type(s.target, '$.address') = 'object'
       AND (SELECT json_group_object(key, value ORDER BY key) FROM json_each(a.target, '$.address') WHERE key != 'message_id')
         = (SELECT json_group_object(key, value ORDER BY key) FROM json_each(s.target, '$.address') WHERE key != 'message_id')
       AND (json_extract(a.target, '$.address.thread') IS NOT '1' OR 'thread:' || json_extract(a.target, '$.address.thread_id') = s.session_key)
       AND NOT EXISTS (SELECT 1 FROM revisions r WHERE r.subject = a.receipt_subject AND r.deleted = 1);`,
  // Where things are said that come later than what was asked. A run has one place, fixed as it
  // begins: everything it sends goes there. A piece of work and a timer keep the place of the run
  // that made them, and what comes of them is said there, wherever the conversation has gone since.
  //
  // A run that has a row here with no target has no place: what it would send is sent nowhere,
  // and not somewhere else instead. A run with no row at all is one that says where to answer
  // nothing and is of no work or timer (automation with nowhere to answer): as before places were kept.
  // A timer marked `before` (1) was set before places were kept: its place is made out once, as
  // it first fires, from where its conversation is answered, and kept; where none can be made
  // out it is marked (2) as to be set anew, and says nothing anywhere.
  //
  // What there is as this step runs is given its place from what is still kept of how it was asked
  // for. Work (ended or not: what it brought may still be waiting, or be in a run that was put off):
  // from the request it was made again for, or from the events taken up by the run, of the work's
  // own conversation, that is shown to have handed it over (see below). A run under way: from the request it carries on,
  // the events it took up, or the work whose report (or overdue word) it took up; one that took up
  // such a report of work with no place is marked as having none. Work of which nothing is kept
  // gets none: its end is then said nowhere, rather than to whoever spoke last.
  `CREATE TABLE IF NOT EXISTS run_place (run_id TEXT PRIMARY KEY, target TEXT);
   CREATE TABLE IF NOT EXISTS task_where (task_id TEXT PRIMARY KEY, target TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS timer_where (timer_id TEXT PRIMARY KEY, target TEXT, before INTEGER NOT NULL DEFAULT 0);
   -- Runs of which an answer was written and certainly reached nobody, the place it was for being gone: that it was so, and when. Nothing of the answer.
   CREATE TABLE IF NOT EXISTS answers_lost (run_id TEXT PRIMARY KEY, at INTEGER NOT NULL);
   INSERT OR IGNORE INTO task_where (task_id, target)
     SELECT t.id, c.target FROM tasks t JOIN continuations c ON c.id = t.op_id WHERE c.target IS NOT NULL;
   -- Otherwise from the runs that are shown to have made it: a call of the tool that hands work over, answered,
   -- in the work's own conversation, with this very piece of work. (Not by the call's id alone: ids of calls come
   -- round again, and an older call of another tool may bear the same one.) Each such run's place is where the
   -- latest of the events it took up says to answer. Only where every such run has one, and it is one and the same.
   INSERT OR IGNORE INTO task_where (task_id, target)
     SELECT task_id, MIN(place) FROM (
       SELECT made.task_id AS task_id, (SELECT i.reply_to FROM inbox i WHERE i.run_id = made.run_id AND i.session_key = made.session_key AND i.reply_to IS NOT NULL ORDER BY i.id DESC LIMIT 1) AS place
       FROM (
         SELECT DISTINCT t.id AS task_id, t.session_key AS session_key, answered.run_id AS run_id
         FROM tasks t
         JOIN sessions s ON s.session_key = t.session_key
         JOIN items answered ON answered.session_id = s.id AND answered.run_id IS NOT NULL AND json_valid(answered.item)
           AND json_extract(answered.item, '$.type') = 'function_call_output'
           AND json_valid(json_extract(answered.item, '$.output'))
           AND COALESCE(json_extract(json_extract(answered.item, '$.output'), '$.work_id'), json_extract(json_extract(answered.item, '$.output'), '$.task_id')) = t.id
         JOIN items called ON called.session_id = s.id AND called.run_id = answered.run_id AND json_valid(called.item)
           AND json_extract(called.item, '$.type') = 'function_call'
           AND json_extract(called.item, '$.call_id') = json_extract(answered.item, '$.call_id')
           AND json_extract(called.item, '$.name') IN ('hand_over', 'dispatch_task')
       ) made
     ) GROUP BY task_id HAVING COUNT(*) = COUNT(place) AND COUNT(DISTINCT place) = 1;
   INSERT OR IGNORE INTO run_place (run_id, target)
     SELECT id, place FROM (
       SELECT r.id AS id, COALESCE(
         (SELECT c.target FROM continuations c WHERE c.run_id = r.id AND c.status = 'resuming' AND c.target IS NOT NULL LIMIT 1),
         (SELECT i.reply_to FROM inbox i WHERE i.run_id = r.id AND i.reply_to IS NOT NULL ORDER BY i.id DESC LIMIT 1),
         (SELECT w.target FROM task_where w WHERE w.task_id = (
            SELECT CASE i.source WHEN 'worker' THEN json_extract(i.principal, '$.id') ELSE json_extract(i.data, '$.task_id') END
            FROM inbox i WHERE i.run_id = r.id AND i.source IN ('worker', 'timer') ORDER BY i.id LIMIT 1))) AS place
       FROM runs r WHERE r.status = 'running') WHERE place IS NOT NULL;
   INSERT OR IGNORE INTO run_place (run_id, target)
     SELECT r.id, NULL FROM runs r WHERE r.status = 'running' AND EXISTS (
       SELECT 1 FROM inbox i WHERE i.run_id = r.id AND (i.source = 'worker' OR (i.source = 'timer' AND json_extract(i.data, '$.task_id') IS NOT NULL)));
   INSERT OR IGNORE INTO timer_where (timer_id, target, before) SELECT id, NULL, 1 FROM timers WHERE data IS NULL OR json_extract(data, '$.task_id') IS NULL;`,
  // 48: messages of the conversation attached to a task as it was handed over (see Attached). Which
  // messages (`refs`: each by its ref, with when it was written and how long it was then; never its
  // words, which are read from the record each time the task is started); every earlier task in the
  // line it goes on from that was given some (`lineage`: their words are in what those left);
  // where they were attached from (`bound`: this Brain, the conversation, the place it is
  // answered at); and whether a worker was ever asked to start the task with them (`sent`: it may
  // then hold them, whatever was heard back). A row only for a task that has either. Tasks from
  // before this have none, and are as they were.
  `CREATE TABLE IF NOT EXISTS task_material (task_id TEXT PRIMARY KEY, refs TEXT NOT NULL, lineage TEXT NOT NULL, bound TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);`,
  // 49: what step 46 keeps beside what was said, made sure of (see repairAnswers): some databases
  // ran that step in an earlier form. The work is done before this; the step itself is its mark.
  `SELECT 1;`,
  // 50: which run handed a piece of work over, kept as the work is written: so that a run ended
  // without its record being read can have the work it left half handed over asked about by whose
  // it is, whatever else of the conversation is under way (see Runner.owed).
  `CREATE TABLE IF NOT EXISTS task_run (task_id TEXT PRIMARY KEY, run_id TEXT NOT NULL);
   CREATE INDEX IF NOT EXISTS task_run_by_run ON task_run(run_id);`,
  // 51: what was heard in a group where listening is on (see SideChat): messages that did not
  // mention the agent. Kept apart from the inbox, which they never enter: nothing that goes by the
  // inbox (runs, approvals, replies, pictures, what a person said lately) can take them up. Their
  // words are emptied when taken back, when kept for longer than the chat's retention, and at once
  // when listening is turned off. And since when each member is known to be in the chat, as far as
  // it is known: what was heard before someone was there is not read back to them.
  `CREATE TABLE IF NOT EXISTS side_chat (
     id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, source_id TEXT NOT NULL, session_key TEXT NOT NULL,
     person TEXT NOT NULL, text TEXT, written_at INTEGER, received_at INTEGER NOT NULL, recalled INTEGER NOT NULL DEFAULT 0,
     gen INTEGER NOT NULL, UNIQUE (source, source_id));
   CREATE INDEX IF NOT EXISTS side_chat_by_session ON side_chat (session_key, received_at);
   CREATE TABLE IF NOT EXISTS side_chat_members (person TEXT PRIMARY KEY, joined_at INTEGER NOT NULL);`,
  // 52: when a member was last said to have left (see SideChat.left): word of them coming in that is not
  // later than that is word from before they left, come late, and counts them in from nothing.
  // (The column is added just before, where it is not there yet: see BEFORE.)
  `SELECT 1;`,
  // 53: the same again, for a database that ran step 52 in an earlier form of it (without guessed_at).
  `SELECT 1;`,
  // 54: what a piece of work's worker said to keep of it as it was handed over (for the sandbox: the repositories it is
  // on, each with the asker's message it was lent their authorisation on), kept for as long as the work is: given to
  // work that goes on from it, whether or not it has started yet.
  `CREATE TABLE IF NOT EXISTS task_handed (task_id TEXT PRIMARY KEY, handed TEXT NOT NULL);`,
  // 55: a chat's watching of repositories (RFC #201, see watch.ts): what is to be said of what was opened, by the
  // outbox row that says it; what was let go in each hour (one by one, and summaries); and what waits for the hour's summary.
  `CREATE TABLE IF NOT EXISTS watch_out (idem TEXT PRIMARY KEY, kind TEXT NOT NULL, item TEXT NOT NULL, dest TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS watch_sent (idem TEXT PRIMARY KEY, hour INTEGER NOT NULL, repo_id INTEGER NOT NULL, kind TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS watch_pending (key TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, kind TEXT NOT NULL, opened_at INTEGER NOT NULL, received_at INTEGER NOT NULL, dest TEXT NOT NULL, at INTEGER NOT NULL);
   -- A connector's words of something set up outside (a chat's link to a repository, by its name) are private from now
   -- on as they are kept: those kept before are made so too, and what was said of a failed attempt at any of them is
   -- withheld, whatever it still waits for. Only one that went, or never will, loses its words: one still to go keeps
   -- them, and how often and when it is tried again, as private words do until they have gone.
   UPDATE outbox SET private = 1, error = CASE WHEN error IS NULL THEN NULL ELSE 'delivery failed; the details are not kept' END WHERE idem LIKE 'announce:%';
   UPDATE outbox SET text = '', review = NULL WHERE idem LIKE 'announce:%' AND status IN ('sent', 'dead', 'unverified', 'void', 'withdrawn');`,
  // 56: a push that could be put before nobody alone, refused to its work: owed until the work has it, and tried
  // again in its time (see Tasks.#refuseOwed). (55 is #204's, the same here as there, so that either order of
  // merging leaves the one chain 54 -> 55 -> 56.)
  // A refusal is its question's: once the question is no longer the one open (answered, withdrawn, given up, or another
  // asked in its place), what is owed of it ends, in the very step that ends the question.
  `CREATE TABLE IF NOT EXISTS task_refusals (task_id TEXT NOT NULL, question_id TEXT NOT NULL, reason TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, PRIMARY KEY (task_id, question_id));
   CREATE TRIGGER IF NOT EXISTS task_refusals_end AFTER UPDATE OF status, pending ON tasks BEGIN
     DELETE FROM task_refusals WHERE task_id = NEW.id AND (NEW.status != 'needs_input' OR NEW.pending IS NULL OR json_extract(NEW.pending, '$.id') IS NOT task_refusals.question_id);
   END;`,
  // 57: what a timer was given to do in the name of whoever set it (RFC #228, see delegation.ts), kept with it from when
  // it was set; and, for work a run of it handed over, which delegation (by its timer and when it was made) it goes by.
  // (The column is added before it, where it is not there yet: see timerDelegation.)
  `CREATE TABLE IF NOT EXISTS task_delegation (task_id TEXT PRIMARY KEY, timer_id TEXT NOT NULL, made INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS delegation_told (timer_id TEXT NOT NULL, kind TEXT NOT NULL, reason TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (timer_id, kind, reason));`,
  // 58: updates of a watched repository (RFC #231, see watch.ts): each update handed here, by its event key, until it is
  // judged; which were told here (or judged, with no message), each with the message that told it; the first message of
  // each thing here, that later ones reply under; what the chat spent on judging them each day; updates set aside for
  // the hour's summary of updates; and counts of what was let go without being judged.
  `CREATE TABLE IF NOT EXISTS watch_events (event_key TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, number INTEGER NOT NULL, kind TEXT NOT NULL, aspect TEXT NOT NULL, item TEXT NOT NULL, dest TEXT NOT NULL, received_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'pending');
   CREATE INDEX IF NOT EXISTS watch_events_by_thing ON watch_events (status, repo_id, number, received_at);
   CREATE TABLE IF NOT EXISTS watch_told (event_key TEXT PRIMARY KEY, message_ref TEXT, at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS watch_roots (repo_id INTEGER NOT NULL, number INTEGER NOT NULL, message_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (repo_id, number));
   CREATE TABLE IF NOT EXISTS watch_budget (day TEXT PRIMARY KEY, filters INTEGER NOT NULL DEFAULT 0, rounds INTEGER NOT NULL DEFAULT 0, tokens INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE IF NOT EXISTS watch_update_pending (key TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, kind TEXT NOT NULL, aspect TEXT NOT NULL, watch TEXT NOT NULL, at INTEGER NOT NULL, received_at INTEGER NOT NULL, dest TEXT NOT NULL, aside_at INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS watch_counts (name TEXT PRIMARY KEY, n INTEGER NOT NULL DEFAULT 0);`,
  // A proposal the agent made to ask for reviews in a person's name (docs/design/writes-like-a-colleague.zh-CN.md §2 R3):
  // its items, frozen with the one message that carries it (outbox_id), and, once delivered, that message and whom it
  // answered. Only that person, replying directly to that very message, can accept it.
  `CREATE TABLE IF NOT EXISTS proposals (id TEXT NOT NULL, seq INTEGER NOT NULL, run_id TEXT NOT NULL, session_id TEXT NOT NULL, repo TEXT NOT NULL, repo_id INTEGER NOT NULL, number INTEGER NOT NULL, users TEXT NOT NULL, teams TEXT NOT NULL, condition TEXT NOT NULL, outbox_id INTEGER, said_subject TEXT, person TEXT, created_at INTEGER NOT NULL, PRIMARY KEY (id, seq));
   CREATE INDEX IF NOT EXISTS proposals_said ON proposals(said_subject);
   CREATE INDEX IF NOT EXISTS proposals_outbox ON proposals(outbox_id);`,
  // What a reminder's run wrote to send before its items were kept with what it read (RFC #257 §24.5), held only to the
  // reminder as a whole: never sent. One whose sending was begun keeps that it may have arrived (unverified); its words
  // are not kept. (Every attempt is also held to the same rule as it is made: see Requests.over.)
  `UPDATE outbox SET status = CASE WHEN started = 1 AND uncertain = 1 THEN 'unverified' ELSE 'void' END, text = '', review = NULL, error = NULL WHERE status IN ('pending', 'draft') AND guard LIKE '%"delegation|%' AND guard NOT LIKE '%"basis|%';`,
  // Private watches own a copy of the request basis for as long as this subscription is live.
  `CREATE TABLE IF NOT EXISTS setter_watches (version TEXT PRIMARY KEY, setter TEXT NOT NULL, repo_id INTEGER NOT NULL, spec TEXT NOT NULL, basis TEXT NOT NULL, created_at INTEGER NOT NULL, active_at INTEGER, ended INTEGER NOT NULL DEFAULT 0, check_at INTEGER NOT NULL);
   CREATE UNIQUE INDEX IF NOT EXISTS setter_watches_live ON setter_watches(setter,repo_id) WHERE ended = 0;`,
  // CI delivery ledger, open PR index and durable readback queue. Each activation owns its work.
  `CREATE TABLE IF NOT EXISTS ci_sites (repo_id INTEGER PRIMARY KEY, epoch TEXT NOT NULL, page INTEGER NOT NULL DEFAULT 1, scan_at INTEGER NOT NULL, scan_since INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS ci_signals (id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, epoch TEXT NOT NULL, head TEXT NOT NULL, signal TEXT NOT NULL, received_at INTEGER NOT NULL);
   CREATE INDEX IF NOT EXISTS ci_signal_head ON ci_signals(repo_id,epoch,head,received_at);
   CREATE TABLE IF NOT EXISTS ci_pulls (repo_id INTEGER NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, seen INTEGER NOT NULL, PRIMARY KEY(repo_id,number));
   CREATE INDEX IF NOT EXISTS ci_pull_head ON ci_pulls(repo_id,head);
   CREATE TABLE IF NOT EXISTS ci_reads (repo_id INTEGER NOT NULL, head TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, due INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(repo_id,head));
   CREATE TABLE IF NOT EXISTS ci_rounds (repo_id INTEGER NOT NULL, epoch TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, state TEXT NOT NULL, original TEXT NOT NULL, shape TEXT NOT NULL, quiet_since INTEGER NOT NULL, started INTEGER NOT NULL, updated INTEGER NOT NULL, version INTEGER NOT NULL, PRIMARY KEY(repo_id,epoch,number,head));
   CREATE INDEX IF NOT EXISTS ci_round_head ON ci_rounds(repo_id,epoch,head);`,
  `CREATE TABLE IF NOT EXISTS ci_cards (id TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, epoch TEXT NOT NULL, number INTEGER NOT NULL, head TEXT NOT NULL, place TEXT NOT NULL, state TEXT NOT NULL, version INTEGER NOT NULL, due INTEGER, receipt TEXT, first_try INTEGER);
   CREATE INDEX IF NOT EXISTS ci_cards_due ON ci_cards(due);
   CREATE TABLE IF NOT EXISTS ci_pr_notices(repo_id INTEGER NOT NULL,epoch TEXT NOT NULL,number INTEGER NOT NULL,head TEXT NOT NULL,version INTEGER NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,due INTEGER, PRIMARY KEY(repo_id,epoch,number,head,version));
   CREATE INDEX IF NOT EXISTS ci_pr_notices_due ON ci_pr_notices(due);`,
  `CREATE TABLE IF NOT EXISTS ci_proposals (id TEXT PRIMARY KEY, task TEXT NOT NULL, held TEXT NOT NULL, repo_id INTEGER NOT NULL, number INTEGER NOT NULL, old_sha TEXT NOT NULL, patch TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, question TEXT, rev INTEGER NOT NULL DEFAULT 0, check_at INTEGER NOT NULL DEFAULT 0, approved_by INTEGER, UNIQUE(task,held));
   CREATE INDEX IF NOT EXISTS ci_proposal_pr ON ci_proposals(repo_id,number,state);
   CREATE TABLE IF NOT EXISTS ci_comments (proposal TEXT NOT NULL, key TEXT NOT NULL, action TEXT NOT NULL, comment TEXT NOT NULL, author INTEGER NOT NULL, PRIMARY KEY(proposal,key));
   CREATE TABLE IF NOT EXISTS ci_objections(proposal TEXT NOT NULL, message TEXT NOT NULL, decision TEXT NOT NULL, PRIMARY KEY(proposal,message));
   CREATE TABLE IF NOT EXISTS ci_stops(repo_id INTEGER NOT NULL, number INTEGER NOT NULL, stopped INTEGER NOT NULL, comment_id INTEGER NOT NULL, PRIMARY KEY(repo_id,number));
   CREATE TABLE IF NOT EXISTS ci_control_words(key TEXT PRIMARY KEY, repo_id INTEGER NOT NULL, number INTEGER NOT NULL,action TEXT NOT NULL,word TEXT NOT NULL,due INTEGER);
   CREATE INDEX IF NOT EXISTS ci_control_due ON ci_control_words(due);`,
  legacyReminderNotice,
  `CREATE TABLE IF NOT EXISTS review_setup_waits (task_id TEXT PRIMARY KEY, next_at INTEGER NOT NULL, expires INTEGER NOT NULL);
   CREATE TABLE IF NOT EXISTS setter_setup_kinds (version TEXT NOT NULL, kind TEXT NOT NULL, enabled_at INTEGER, notice TEXT, PRIMARY KEY(version,kind));`,
  `CREATE INDEX IF NOT EXISTS ci_signal_age ON ci_signals(received_at);
   CREATE INDEX IF NOT EXISTS ci_signal_body_age ON ci_signals(received_at) WHERE signal!='{}';
   CREATE INDEX IF NOT EXISTS ci_round_claim_head ON ci_rounds(repo_id,number,head);`,
  // 68: receipt order across side_chat and inbox. Existing messages have no known position.
  `CREATE INDEX IF NOT EXISTS side_chat_by_written ON side_chat (session_key, written_at);`,
  `CREATE TABLE IF NOT EXISTS setup_disclosures (idem TEXT PRIMARY KEY, run_id TEXT NOT NULL, target TEXT, text TEXT NOT NULL);`,
  `CREATE TABLE IF NOT EXISTS timer_probes (
     timer TEXT PRIMARY KEY REFERENCES timers(id) ON DELETE CASCADE, resource TEXT NOT NULL,
     baseline TEXT, identity TEXT, skips INTEGER NOT NULL DEFAULT 0
   );
   CREATE TABLE IF NOT EXISTS budget_controls (event INTEGER PRIMARY KEY REFERENCES inbox(id) ON DELETE CASCADE, decision TEXT NOT NULL);`,
  // Approval and disambiguation prompts contain a person's task or request words. Keep a live
  // prompt deliverable and its structured question available for the connector's closed card.
  `UPDATE outbox SET private = 1,
       error = CASE WHEN status='unverified' AND started=1 AND error='turn_stopped_after_claim' THEN error
                    WHEN error IS NOT NULL THEN 'delivery failed; the details are not kept' END,
       text = CASE WHEN status IN ('sent','dead','unverified','void','withdrawn') THEN '' ELSE text END,
       review = CASE WHEN status IN ('sent','dead','unverified','void','withdrawn') THEN NULL ELSE review END
     WHERE idem GLOB 'ask:*' OR idem GLOB 'which:*';`,
  // A reading is about one delivered question and one immutable inbox event. Edits have
  // their own event IDs; neither the question text nor the member's words is copied here.
  `CREATE TABLE IF NOT EXISTS worker_reply_readings (
     ask TEXT NOT NULL REFERENCES outbox(idem) ON DELETE CASCADE,
     event INTEGER NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
     verdict TEXT NOT NULL,
     PRIMARY KEY (ask, event)
   );
   CREATE TRIGGER IF NOT EXISTS clear_worker_reply_readings AFTER UPDATE OF closed ON outbox
   WHEN OLD.closed IS NULL AND NEW.closed IS NOT NULL AND OLD.ask IS NOT NULL
   BEGIN DELETE FROM worker_reply_readings WHERE ask=OLD.idem; END;`,
  // Timer status metadata is only needed to compose a pending delivery. The outbox keeps its delivery receipt.
  `DELETE FROM meta WHERE key IN (SELECT 'timer_status_notice:' || idem FROM outbox
     WHERE idem GLOB 'timer-read-paused:*' AND status IN ('void','sent','dead','unverified','withdrawn'));
   CREATE TRIGGER IF NOT EXISTS clear_timer_status_notice AFTER UPDATE OF status ON outbox
   WHEN NEW.idem GLOB 'timer-read-paused:*' AND NEW.status IN ('void','sent','dead','unverified','withdrawn')
   BEGIN DELETE FROM meta WHERE key='timer_status_notice:' || NEW.idem; END;`,
  "SELECT 1;", // The column is added conditionally by githubThrottleCount.
  `CREATE TABLE IF NOT EXISTS public_auth_cards (
     entry TEXT PRIMARY KEY, request TEXT NOT NULL REFERENCES continuations(id) ON DELETE CASCADE,
     interaction TEXT NOT NULL, owner TEXT NOT NULL, person TEXT NOT NULL, app TEXT NOT NULL, org TEXT NOT NULL,
     receipt TEXT UNIQUE, url TEXT, errors INTEGER NOT NULL DEFAULT 0, claim TEXT, attempt TEXT, matched TEXT,
     cancel_after INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, close_at INTEGER, installed INTEGER NOT NULL DEFAULT 0,
     UNIQUE(request,interaction));
   CREATE INDEX IF NOT EXISTS public_auth_retry ON public_auth_cards(retry_at) WHERE retry_at IS NOT NULL;
   CREATE INDEX IF NOT EXISTS public_auth_close ON public_auth_cards(close_at) WHERE close_at IS NOT NULL;
   CREATE TABLE IF NOT EXISTS public_auth_returns (
     entry TEXT NOT NULL REFERENCES public_auth_cards(entry) ON DELETE CASCADE, event TEXT NOT NULL,
     PRIMARY KEY(entry,event));`,
];

/** What a timer's kept place says of when it was set (timer_where.before): before places were kept (its place is made out as it first fires), or that none could be made out then, and it is to be set anew. */
export const TIMER_FROM_BEFORE = 1;
export const TIMER_TO_BE_SET_ANEW = 2;

/**
 * The step that began keeping, beside what was said, whether it may be given again, where it went
 * and what it answered (the one that makes `group_answers`), as a database may have run it in an
 * earlier form: with some of those columns, or with the view made without them. Whatever is
 * missing is added and filled as that step fills it, and the view is made again as it is now.
 *
 * Such a database is known by what the step as it is leaves behind and the earlier forms did not:
 * the view showing `restricted`, and the mark of which deliveries were made before it. There,
 * whatever was kept until now of whether words may be given again was kept without what makes
 * that sure (a turn made private after it had spoken was not marked back): all of it is taken as
 * not known, which is how what was said before the step is taken anyway, and the mark is set at
 * what has been queued so far, sent or not. Nothing is changed where everything is there. Run
 * once, as a step of its own.
 */
function repairAnswers(sql: SqlStorage): void {
  const step = MIGRATIONS.find((each) => each.includes("CREATE VIEW group_answers AS"))!;
  const view = step.slice(step.lastIndexOf("CREATE VIEW group_answers AS"));
  const has = new Set((sql.exec("SELECT name FROM pragma_table_info('said')").toArray() as { name: string }[]).map((each) => each.name));
  for (const [column, type] of [["restricted", "INTEGER"], ["target", "TEXT"], ["in_reply_to", "TEXT"]] as const) if (!has.has(column)) sql.exec(`ALTER TABLE said ADD COLUMN ${column} ${type}`);
  const shown = new Set((sql.exec("SELECT name FROM pragma_table_info('group_answers')").toArray() as { name: string }[]).map((each) => each.name));
  const marked = sql.exec("SELECT 1 FROM meta WHERE key = 'legacy_delivery_through'").toArray().length > 0;
  const earlier = !shown.has("restricted") || !marked;
  if (earlier) {
    sql.exec("UPDATE said SET restricted = NULL WHERE restricted IS NOT NULL");
    sql.exec("INSERT OR REPLACE INTO meta(key,value) SELECT 'legacy_delivery_through', CAST(coalesce(max(id),0) AS TEXT) FROM outbox");
  }
  // (Filled wherever it is empty in a database that is not whole, whichever of its columns were there: an earlier form may have made one and not filled it.)
  if (earlier || !has.has("target")) sql.exec("UPDATE said SET target = (SELECT target FROM outbox WHERE outbox.id = said.outbox_id AND status = 'sent') WHERE target IS NULL");
  if (earlier || !has.has("target") || !has.has("in_reply_to"))
    sql.exec(
      `UPDATE said SET in_reply_to = 'feishu:message:' || json_extract(target, '$.address.message_id')
        WHERE in_reply_to IS NULL AND json_extract(target, '$.connector') = 'feishu' AND json_type(target, '$.address.message_id') = 'text'
          AND json_extract(target, '$.address.thread') IS NOT '1' AND json_extract(target, '$.address.open_id') IS NULL
          AND json_extract(target, '$.address.visible_to') IS NULL`,
    );
  sql.exec("CREATE INDEX IF NOT EXISTS said_parent ON said(session_id, in_reply_to, outbox_id)");
  sql.exec("DROP VIEW IF EXISTS group_answers");
  sql.exec(view);
}

/** Steps that are more than their SQL: what is done, in the same step, before it. */
/**
 * Adds when a member last left, and since when someone not known to be there was taken to be (step 52),
 * where the table does not have them yet.
 */
function memberLeftAt(sql: SqlStorage): void {
  const has = new Set((sql.exec("SELECT name FROM pragma_table_info('side_chat_members')").toArray() as { name: string }[]).map((each) => each.name));
  if (!has.has("left_at")) sql.exec("ALTER TABLE side_chat_members ADD COLUMN left_at INTEGER");
  if (!has.has("guessed_at")) sql.exec("ALTER TABLE side_chat_members ADD COLUMN guessed_at INTEGER");
}

/** A timer's delegation (step 57), where the column is not there yet: a database brought back to an earlier step keeps it. */
function timerDelegation(sql: SqlStorage): void {
  const has = new Set((sql.exec("SELECT name FROM pragma_table_info('timers')").toArray() as { name: string }[]).map((each) => each.name));
  if (!has.has("delegation")) sql.exec("ALTER TABLE timers ADD COLUMN delegation TEXT");
}

function sideChatReceiptOrder(sql: SqlStorage): void {
  if (!sql.exec("SELECT 1 FROM pragma_table_info('side_chat') WHERE name = 'after_inbox'").toArray().length)
    sql.exec("ALTER TABLE side_chat ADD COLUMN after_inbox INTEGER");
}

function workerReplyCalls(sql: SqlStorage): void {
  if (!sql.exec("SELECT 1 FROM pragma_table_info('runs') WHERE name='worker_reply_calls'").toArray().length)
    sql.exec("ALTER TABLE runs ADD COLUMN worker_reply_calls INTEGER NOT NULL DEFAULT 0");
}

function githubThrottleCount(sql: SqlStorage): void {
  if (!sql.exec("SELECT 1 FROM pragma_table_info('github_operation_jobs') WHERE name = 'throttle_count'").toArray().length)
    sql.exec("ALTER TABLE github_operation_jobs ADD COLUMN throttle_count INTEGER NOT NULL DEFAULT 0");
}

const BEFORE: Record<number, (sql: SqlStorage) => void> = { 48: repairAnswers, 51: memberLeftAt, 52: memberLeftAt, 56: timerDelegation, 59: (sql) => { sql.exec(legacyReminderNotice); }, 67: sideChatReceiptOrder, 71: workerReplyCalls, 73: githubThrottleCount, 74: sql => {
  if (!sql.exec("SELECT 1 FROM pragma_table_info('outbox') WHERE name='public_refusal'").toArray().length)
    sql.exec("ALTER TABLE outbox ADD COLUMN public_refusal TEXT");
} };

export function migrate(storage: DurableObjectStorage): void {
  const sql = storage.sql;
  sql.exec(SCHEMA);
  for (;;) {
    const row = sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0] as { value?: string } | undefined;
    const version = Number(row?.value ?? 0);
    if (version >= MIGRATIONS.length) return;
    // A step and its version bump commit together, so a half-applied step is never recorded as done.
    storage.transactionSync(() => {
      BEFORE[version]?.(sql);
      sql.exec(MIGRATIONS[version]);
      sql.exec("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(version + 1));
    });
  }
}
