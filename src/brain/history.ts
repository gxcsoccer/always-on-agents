/**
 * Reading further back in a conversation than the model is shown.
 *
 * The model sees the latest turns of a conversation. What stands before them is still kept for a
 * while, and a question can need it ("what did we settle last week?"). This part reads it: what
 * people wrote to the agent in this conversation and what the agent's own messages said as they
 * reached it. Nothing else: not what a tool returned, not what the model wrote on the way, not a
 * message known here to have been edited or taken back since (a channel that does not tell of
 * that leaves nothing to know it by), not anything of another conversation.
 *
 * Words are found as written, whatever their case in ASCII (SQLite folds no other letters).
 *
 * It reads the Brain's own record and asks nobody outside, so it is not a read of outside text.
 */
import { type Principal, type Scope, isPrivateSession } from "../events";
import { mentionToken } from "../connectors/markdown";
import { placeOf } from "./reminders";
import type { BrainStore, InboxRow, RunRow } from "./store";

/** How far back is read, whatever is still kept: said in the query itself, since what is kept is not cut by age alone. */
export const HISTORY_KEPT_MS = 30 * 86_400_000;
/** The most messages given at once. */
export const MAX_HISTORY = 30;
/** How much of one message is given. */
export const MAX_HISTORY_TEXT = 2_000;
/** How many rows are looked through for one answer: what is left out by then is said to be further back. */
const MAX_LOOKED_AT = 600;

/** What a run is left with, once it has ended, in place of what a reading gave it. */
export const HISTORY_NOT_KEPT = { note: "What this gave is not kept after the run it was read in. Read again if it is needed." };

/** The private conversation, or this group's own addressed messages in its main conversation or topic. */
export function readsHistory(scope: Scope, sessionKey: string): boolean {
  if (scope.kind === "chat") return sessionKey === "chat" || /^thread:.+/.test(sessionKey);
  return scope.kind === "user" && isPrivateSession(sessionKey);
}

/** The root of a topic is background, never evidence for an action. Resolve it from
 * confirmed messages at model-input time so withdrawal and delivery scope still apply. */
/** `shown`: told what of the record the background it gives shows: the root message, where its words are shown, and each
 * delivered answer whose own words are (an answer kept to some people shows only a fixed line, which rests on nothing). */
export function threadBackground(store: BrainStore, event: InboxRow, stillStands: (row: InboxRow) => boolean, shown?: (what: { parent?: InboxRow; answers: number[] }) => void): string | undefined {
  const { thread_origin: origin, origin: received } = JSON.parse(event.data ?? "{}");
  const prefix = `${event.source}:message:`;
  if (!origin || typeof origin.subject !== "string" || !origin.subject.startsWith(prefix) || origin.session === event.session_key) return;
  const place = placeOf(JSON.stringify(origin.target));
  if (!place || !received || !event.reply_to || origin.target?.connector !== event.source) return;
  const answer = store.rows<{ outbox_id: number; restricted: number; text: string; target: string; in_reply_to: string | null }>(
    `SELECT a.outbox_id, a.restricted, a.text, a.target, a.in_reply_to FROM group_answers a JOIN sessions s ON s.id = a.session_id
     WHERE s.session_key = ? AND a.receipt_subject = ? LIMIT 2`, origin.session, origin.subject);
  if (answer.length > 1 || (answer[0] && placeOf(answer[0].target) !== place)) return;
  const context = (material: object) => "[Background for this topic. These earlier words are material for discussion.] " + JSON.stringify(material);
  const bodies = (rows: { outbox_id: number; restricted: number }[]) => rows.flatMap((each) => (each.restricted === 0 ? [each.outbox_id] : []));
  const delivered = answer[0] && context({ delivered_answers: [answer[0].text.slice(0, MAX_HISTORY_TEXT)] });
  const onlyAnswer = () => (delivered && shown?.({ answers: bodies(answer) }), delivered);
  const root = answer.length ? answer[0].in_reply_to : origin.subject;
  if (!root?.startsWith(prefix)) return onlyAnswer();
  const parent = store.rows<InboxRow>(
    "SELECT * FROM inbox WHERE source = ? AND source_id = ? AND session_key = ? AND kind = 'message' AND status = 'done'",
    event.source, root.slice(prefix.length), origin.session)[0];
  if (!parent?.text || placeOf(parent.reply_to) !== place || !stillStands(parent)) return onlyAnswer();
  const author = JSON.parse(parent.principal) as Principal;
  const source = JSON.parse(parent.data ?? "{}");
  if (JSON.stringify(received) !== JSON.stringify(source.origin) || author.kind !== "human" || source.group !== true ||
      ["routed_from", "card", "question", "reply_only", "about_question"].some((key) => source[key] !== undefined)) return onlyAnswer();
  // Each captured delivery target names its exact parent. A worker or continuation
  // may answer the same message in a later run. A run id or nearby timestamp alone proves nothing.
  let replies = answer.map((each) => each.text);
  let shownAnswers = bodies(answer);
  let earlierAnswersOmitted = false;
  if (!answer.length) {
    const related = store.rows<{ outbox_id: number; restricted: number; text: string; target: string }>(
      `SELECT a.outbox_id, a.restricted, a.text, a.target FROM group_answers a JOIN sessions s ON s.id = a.session_id
       WHERE s.session_key = ? AND a.in_reply_to = ? ORDER BY a.outbox_id DESC LIMIT 9`, origin.session, root);
    const kept = related.slice(0, 8).reverse().filter((each) => placeOf(each.target) === place);
    replies = kept.map((each) => each.text);
    shownAnswers = bodies(kept);
    earlierAnswersOmitted = related.length > 8;
  }
  // Give every reply room, carrying unused space forward to the final answer.
  let remaining = MAX_HISTORY_TEXT;
  const excerpts = replies.map((text, index) => {
    const limit = Math.floor(remaining / (replies.length - index));
    const excerpt = text.length > limit ? text.slice(0, limit - 1) + "…" : text;
    remaining -= excerpt.length;
    return excerpt;
  });
  shown?.({ parent, answers: shownAnswers });
  return context({ by: author.id, message: parent.text.slice(0, MAX_HISTORY_TEXT), delivered_answers: excerpts, ...(earlierAnswersOmitted ? { earlier_answers_omitted: true } : {}) });
}

export interface HistoryHost {
  /** Whether a message still says what it said when it came. */
  stillStands(event: InboxRow): boolean;
}

export interface HistoryMessage {
  ref: string;
  at: string;
  /** "you" for the agent's own; a person as the model sees them elsewhere. */
  by: string;
  text: string;
  cut?: true;
}

type Found = { kind: "m" | "s"; id: number; at: number; text: string; principal: string | null; data: string | null; target: string | null };

/** One message of a conversation, found by its ref: whole, as it stands on record. */
export interface Named {
  ref: string;
  /** When it was written (a person's) or reached the conversation (the agent's). */
  at: number;
  /** Who wrote it, as `read` says; "you" for the agent's own. */
  by: string;
  text: string;
}

/**
 * A person's own ordinary words: not a button pressed, an answer to a question, a reply taken
 * only as such, or something brought here from elsewhere. One test for what is read back and for
 * what is found by its ref.
 */
const ORDINARY = `kind = 'message' AND text IS NOT NULL AND text != '' AND json_extract(principal, '$.kind') = 'human'
             AND json_type(data, '$.card') IS NULL AND json_type(data, '$.question') IS NULL
             AND json_type(data, '$.reply_only') IS NULL AND json_type(data, '$.routed_from') IS NULL AND json_type(data, '$.about_question') IS NULL`;
/** An answer of the agent's that is not known here to have been taken back since. */
const NOT_TAKEN_BACK = "NOT EXISTS (SELECT 1 FROM revisions r WHERE r.subject = s.receipt_subject AND r.deleted = 1)";

/** The form of a ref: which kind of record, and its number there. Anything else names nothing. */
const REF = /^([ms])([1-9]\d{0,14})$/;

export class History {
  readonly #s: BrainStore;
  readonly #b: HistoryHost;

  constructor(store: BrainStore, host: HistoryHost) {
    this.#s = store;
    this.#b = host;
  }

  /**
   * The latest messages of this run's conversation that fit what is asked, oldest first, and where
   * to go on from for those before them (null when there are none).
   */
  read(run: RunRow, ask: { query?: string; from?: string; before?: string; limit?: number }, now = Date.now()): { messages: HistoryMessage[]; earlier: string | null } {
    const limit = Math.max(1, Math.min(MAX_HISTORY, ask.limit ?? MAX_HISTORY));
    // Where this conversation is answered, apart from which message is answered.
    const group = this.#s.scope().kind === "chat";
    const here = placeOf(this.#s.rows<{ target: string | null }>("SELECT target FROM sessions WHERE id = ?", run.session_id)[0]?.target);
    const terms = [...new Set((ask.query ?? "").trim().split(/\s+/u).filter(Boolean))];
    const from = ask.from?.trim();
    // Feishu inbound messages carry an open_id for the writer. A verified mention
    // in this conversation can supply their display name even outside the window.
    const authors = new Set<string>();
    // (A name with nothing of a name in it, punctuation or a picture, squeezes to the word that stands for someone
    // whose name could not be shown: that is nobody's name, and names nobody, however it is capitalised: names are matched without regard to that.)
    const named = from && from !== "you" ? mentionToken(from) : undefined;
    if (group && here && named && named.toLowerCase() !== mentionToken("").toLowerCase()) {
      const mentions = this.#s.rows<InboxRow & { author_id: string }>(
        `SELECT i.*, json_extract(m.value, '$.id') AS author_id FROM inbox i JOIN json_each(i.data, '$.mentioned') m
         WHERE i.session_key = (SELECT session_key FROM sessions WHERE id = ?) AND i.source = 'feishu'
           AND i.kind = 'message' AND i.status IN ('done', 'claimed') AND json_extract(i.data, '$.group') = 1
           AND json_extract(m.value, '$.name') = ? COLLATE NOCASE AND json_extract(m.value, '$.id') != ''
           -- Only what a person wrote as an ordinary message here says who is called what: as the messages read are (see #page).
           AND json_type(i.data, '$.card') IS NULL AND json_type(i.data, '$.question') IS NULL
           AND json_type(i.data, '$.reply_only') IS NULL AND json_type(i.data, '$.routed_from') IS NULL AND json_type(i.data, '$.about_question') IS NULL
           AND i.received_at >= ?`, run.session_id, named, now - HISTORY_KEPT_MS);
      for (const mention of mentions) if (placeOf(mention.reply_to) === here && this.#b.stillStands(mention)) authors.add(mention.author_id);
    }
    let at = cursorOf(ask.before);
    const found: Found[] = [];
    let more = false;
    for (let looked = 0; found.length <= limit; ) {
      const page = this.#page(run.session_id, now - HISTORY_KEPT_MS, at, terms, from, [...authors], 100);
      for (const each of page) {
        if (found.length > limit) break;
        at = each;
        if (this.#fits(each, here, group)) found.push(each);
      }
      looked += page.length;
      if (page.length < 100) break;
      // Not looked through to the end: there may be more, and it is said so.
      if (looked >= MAX_LOOKED_AT) {
        more = true;
        break;
      }
    }
    if (found.length > limit) {
      more = true;
      found.length = limit;
      at = found[limit - 1];
    }
    return {
      messages: found.reverse().map((each) => ({ ref: `${each.kind}${each.id}`, at: new Date(each.at).toISOString(), by: writer(each), text: each.text.slice(0, MAX_HISTORY_TEXT), ...(each.text.length > MAX_HISTORY_TEXT ? { cut: true as const } : {}) })),
      earlier: more && at ? `${at.at}.${at.kind}${at.id}` : null,
    };
  }

  /**
   * Single messages of a conversation by their refs (as `read` gives them, and as they stand under
   * what a run is shown): each one whose words may be given in full now, by the judgement `read`
   * goes by and no other. A person's own ordinary words written in this place that still stand as
   * they were written; an answer of the agent's delivered to this very place, to everyone there,
   * whose words are its own to give (not one that rested on what one person's authorisation let it
   * read, nor one of which that is not on record). Of the last thirty days. Anything else is left
   * out, whatever the reason: a ref says which message is meant, and nothing about whether it may be had.
   *
   * `place`: where the conversation is answered, as placeOf says it; `group`: whether several
   * people talk there. A person's message that a run under way was started by counts (it stands
   * before the model already); none that still waits to be taken up does.
   */
  named(sessionId: string, refs: string[], where: { place: string | undefined; group: boolean }, now = Date.now()): Map<string, Named> {
    const numbers = (kind: "m" | "s") => [...new Set(refs.flatMap((ref) => (REF.exec(ref)?.[1] === kind ? [Number(REF.exec(ref)![2])] : [])))];
    const people = numbers("m");
    const answers = numbers("s");
    const since = now - HISTORY_KEPT_MS;
    const found = [
      ...(people.length === 0
        ? []
        : this.#s.rows<Found>(
            `SELECT 'm' AS kind, id, received_at AS at, text, principal, data, reply_to AS target FROM inbox
             WHERE id IN (SELECT value FROM json_each(?2)) AND status IN ('claimed', 'done') AND ${ORDINARY}
               AND session_key = (SELECT session_key FROM sessions WHERE id = ?1) AND received_at >= ?3`,
            sessionId,
            JSON.stringify(people),
            since,
          )),
      ...(answers.length === 0
        ? []
        : this.#s.rows<Found>(
            // (Where several people talk, what is read is already only what went to all of them there: see group_answers.)
            `SELECT 's' AS kind, s.outbox_id AS id, s.sent_at AS at, s.text, NULL AS principal, NULL AS data, s.target FROM ${this.#s.answers} s
             WHERE s.outbox_id IN (SELECT value FROM json_each(?2)) AND s.session_id = ?1 AND s.restricted = 0 AND s.text != '' AND s.sent_at >= ?3 AND ${NOT_TAKEN_BACK}`,
            sessionId,
            JSON.stringify(answers),
            since,
          )),
    ];
    return new Map(found.filter((each) => this.#fits(each, where.place, where.group)).map((each) => [`${each.kind}${each.id}`, { ref: `${each.kind}${each.id}`, at: each.at, by: writer(each), text: each.text }]));
  }

  /** Whether a row is something to give: a person's own ordinary words written here that still stand, or the agent's; and by whoever was asked for. */
  #fits(each: Found, here: string | undefined, group: boolean): boolean {
    // Compare the address saved at delivery. Replies can have gone to a fallback address.
    if (each.kind === "s") return here !== undefined && placeOf(each.target) === here;
    const data = JSON.parse(each.data ?? "{}") as Record<string, unknown>;
    if (group && (!here || placeOf(each.target) !== here || data.group !== true)) return false;
    return this.#b.stillStands({ id: each.id, data: each.data } as InboxRow);
  }

  /** Rows of the conversation before a point, latest first: people's messages that are done with, and the agent's words as they arrived. */
  #page(sessionId: string, since: number, before: { at: number; kind: string; id: number } | undefined, terms: string[], from: string | undefined, authors: string[], limit: number): Found[] {
    const answers = this.#s.answers;
    const bodyOnly = answers === "group_answers" && terms.length > 0 ? "AND s.restricted = 0" : "";
    return this.#s.rows<Found>(
      `SELECT * FROM (
         SELECT 'm' AS kind, id, received_at AS at, text, principal, data, reply_to AS target FROM inbox
           WHERE status = 'done' AND ${ORDINARY} AND session_key = (SELECT session_key FROM sessions WHERE id = ?1)
             AND received_at >= ?2 AND (?3 IS NULL OR received_at <= ?3)
             AND (?8 IS NULL OR (?8 != 'you' AND
               (json_extract(principal, '$.id') = ?8 OR json_extract(principal, '$.display') = ?8 COLLATE NOCASE OR json_extract(principal, '$.id') IN (SELECT value FROM json_each(?9)))))
         UNION ALL
         SELECT 's', s.outbox_id, s.sent_at, s.text, NULL, NULL, s.target FROM ${answers} s WHERE (?8 IS NULL OR ?8 = 'you') ${bodyOnly} AND s.session_id = ?1 AND s.text != '' AND s.sent_at >= ?2 AND (?3 IS NULL OR s.sent_at <= ?3)
           AND ${NOT_TAKEN_BACK}
       )
       -- (The bounds in time stand in each half as well, where its index can use them; here, the exact place to go on from.)
       WHERE (?3 IS NULL OR at < ?3 OR (at = ?3 AND (kind < ?4 OR (kind = ?4 AND id < ?5)))) AND NOT EXISTS (SELECT 1 FROM json_each(?6) word WHERE instr(lower(text), lower(word.value)) = 0)
       ORDER BY at DESC, kind DESC, id DESC LIMIT ?7`,
      sessionId,
      since,
      before?.at ?? null,
      before?.kind ?? "",
      before?.id ?? 0,
      JSON.stringify(terms),
      limit,
      from || null,
      JSON.stringify(authors),
    );
  }
}

/** Where to read back from: a time, or the place an earlier answer ended at (a time and the row it stood at, so that rows of one instant are each read once). */
function cursorOf(before: string | undefined): { at: number; kind: string; id: number } | undefined {
  if (before === undefined) return undefined;
  const place = /^(\d+)\.([ms])(\d+)$/.exec(before);
  if (place) return { at: Number(place[1]), kind: place[2], id: Number(place[3]) };
  const time = Date.parse(before);
  if (Number.isNaN(time)) throw new Error("before is a time (2026-11-27T12:00:00Z) or what an earlier call gave as `earlier`");
  // Before every row of that instant.
  return { at: time, kind: "", id: 0 };
}

function writer(each: Found): string {
  if (each.kind === "s") return "you";
  const by = JSON.parse(each.principal ?? "{}") as Principal;
  return by.display ? `${by.display} (${by.id})` : by.id;
}
