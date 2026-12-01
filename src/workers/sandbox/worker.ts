/** The sandbox as a worker: a coding agent in a container of its own, one for each piece of work. */
import { repositoryNamed, standsUnder } from "../../connectors/github-app";
import { chatLendCondition, chatLendHolds, lendForStart, lendHolds, lentCondition, readChatLend, readLend } from "../../connectors/github-lend";
import type { Started, Worker } from "../types";

/** The repositories given beside the first, each once by its name (whatever case or ending), and not the first again: one list, for starting and for going on. */
function beside(first: string | undefined, given: unknown): string[] {
  const seen = new Set([repositoryNamed(first)]);
  return Array.isArray(given) ? (given as string[]).filter((each) => typeof each === "string" && !seen.has(repositoryNamed(each)) && (seen.add(repositoryNamed(each)), true)) : [];
}

export const sandboxWorker: Worker = {
  name: "sandbox",
  description:
    "A coding agent that runs in its own sandbox: it runs shell commands, reads and changes code, runs what is already there, and uses git on the repository you gave it (or on several, where one piece of work needs them together: give the first as repository and the rest as repositories, one task for all of them). It can also read those repositories on GitHub (their issues, pull requests and comments; searching their issues), and no other. It cannot open links that need a login, message anyone, post a comment, open an issue or a pull request, and it cannot download packages from registries such as npm: never ask it to. For a day after a piece of its work ended well it can go on from it (continue_from): the files as it left them and what it did are there again in a new sandbox; nothing that was approved then is. Alone with one person, or in a group chat of the organisation's own (no setting up of the chat needed), on repositories of the organisation's that are not public and that the person who asked named themselves, it reads them with that person's own GitHub authorisation (they are asked to authorise first if they have not): no copy is kept of the files of such work (its result is told as ever), so it cannot be gone on from, and if its sandbox is lost it ends and has to be handed over anew (say so to them when you hand it over); nothing can be named to follow it. Ask for what you need in its final answer; you are the one who tells people. When you pass a result on, say what was found, and leave out what it could not do only because of how you briefed it.",
  acts_as: "agent",
  options: {
    repository: { type: ["string", "null"], description: "An https://github.com/... URL to clone first (it is where the work runs), or null." },
    repositories: { type: ["array", "null"], items: { type: "string" }, description: "More https://github.com/... URLs the same work needs too, each cloned beside the first (under /workspace/job/<owner>__<name>), or null. Where the person named several repositories for one piece of work (checking or comparing them, say), hand them to one task this way rather than one task each." },
    link_chat: { type: ["boolean", "null"], description: "Only where the person asked for this group chat to be set up lastingly for the repository (so that anyone here may have work done on it): true. Otherwise null: the person's own authorisation is used for what they named." },
  },
  accepts(options, scope) {
    const repository = options.repository ?? null;
    const others = options.repositories ?? null;
    // (No "." or ".." for an owner or a name: those are not repositories, and would name places in the sandbox.)
    const dotted = (each: unknown) => typeof each === "string" && /^https:\/\/github\.com\/(?:\.{1,2}\/|[^/]+\/\.{1,2}(?:\.git)?$)/.test(each);
    if (dotted(repository) || (Array.isArray(others) && others.some(dotted))) throw new Error("repository must be an https://github.com/owner/name URL");
    if (options.link_chat === true) {
      if (scope.kind !== "chat") throw new Error("link_chat is for a group chat only");
      if (repository === null) throw new Error("link_chat needs the repository the chat is to be set up for");
      if (Array.isArray(others) && others.length > 0) throw new Error("link_chat is for one repository: leave repositories null");
    }
    if (others !== null) {
      if (!Array.isArray(others) || others.length > 5 || !others.every((each) => typeof each === "string" && /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/.test(each))) throw new Error("repositories must be at most 5 https://github.com/owner/name URLs");
      if (others.length > 0 && repository === null) throw new Error("give the first repository as repository, and only the others as repositories");
      if (others.length > 0 && scope.kind === "repo") throw new Error(`in this repository's conversation a task can only work on ${scope.id}`);
    }
    if (options.link_chat != null && typeof options.link_chat !== "boolean") throw new Error("link_chat must be true or null");
    if (repository === null) return;
    if (typeof repository !== "string" || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+?(\.git)?$/.test(repository)) throw new Error("repository must be an https://github.com/owner/name URL");
    // Credentials for a repository are lent only inside that repository's own scope, so that is the
    // only repository such a scope may send this worker to.
    if (scope.kind === "repo" && repository.replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").toLowerCase() !== scope.id.toLowerCase()) throw new Error(`in this repository's conversation a task can only work on ${scope.id}`);
  },
  goes_on: true,
  takes_material: true,
  // Whether it is lent anything for the repository is the GitHub connector's to say.
  prepareStart: (env, about) => lendForStart(env, about),
  // (Work bound to a chat's link: by that link. To a person's authorisation: by that. Bound to nothing: by the right its
  // files came to be under, which the task itself keeps.)
  holds: (env, record, work) => {
    const chat = readChatLend(record);
    if (chat) return chatLendHolds(env, chat);
    return record !== undefined ? lendHolds(env, record) : work ? env.TASKS.getByName(work.id).standsUnder() : Promise.resolve("holds" as const);
  },
  // (By the chat's link it was bound to; or, bound to nothing, by the right the task itself says its files came under:
  // one handed over before such things were kept with the work, or one that goes on from such work.)
  guard: async (env, record, work) => {
    const chat = readChatLend(record);
    if (chat) return { connector: "github", condition: chatLendCondition(chat) };
    // Lent a person's own authorisation in a group: said there only while that stands (see lentCondition).
    const person = readLend(record);
    const lent = person ? lentCondition(person) : undefined;
    if (lent) return { connector: "github", condition: lent };
    const came = record === undefined ? await env.TASKS.getByName(work.id).cameUnder() : undefined;
    return came ? { connector: "github", condition: `github|under|${came.repo}|${came.under}` } : undefined;
  },
  async start(env, work) {
    const repository = typeof work.options.repository === "string" ? work.options.repository : undefined;
    // Going on from an earlier task: what it left is asked of it, and handed to the new one.
    let seed: { from: string; record: unknown; cwd: string; repository?: string; others?: string[]; under?: string; source?: "anyone" | "repo" | "link"; material?: true } | undefined;
    const child = env.TASKS.getByName(work.id);
    const told = (state: { phase: string; error?: string }): Started => (state.phase === "failed" || state.phase === "lost" ? { state: "refused", error: state.error ?? "unknown error" } : { state: "started" });
    if (work.continue_from !== undefined) {
      // A start made again: one that was already taken answers for itself. What the earlier task
      // still keeps matters only to a start that is the first.
      const standing = await child.status();
      if ("phase" in standing) return told(standing as { phase: string; error?: string });
      const left = await env.TASKS.getByName(work.continue_from).snapshot();
      if (left === "lent") {
        if ((await child.claimed()) === "there") {
          const now = await child.status();
          if ("phase" in now) return told(now as { phase: string; error?: string });
        }
        return { state: "refused", error: "that earlier piece of work read a repository with the person's own GitHub authorisation, and nothing is kept of such work to go on from: hand this over as something new, with the repository, and put what it needs to know in the brief" };
      }
      if (!left) {
        // Not kept. Before saying that nothing was started, the new task's id is closed, so that an
        // earlier attempt at this start still on its way cannot begin after this answer; if it
        // has begun meanwhile, that is what happened.
        if ((await child.claimed()) === "there") {
          const now = await child.status();
          if ("phase" in now) return told(now as { phase: string; error?: string });
        }
        return { state: "refused", error: "what that earlier piece of work left is no longer kept (it is kept for a day after it ends): hand this over as something new, and put what it needs to know in the brief" };
      }
      // What the earlier one left is of a repository it was lent a credential for: gone on from only
      // where that repository may still be worked on from here (a chat's link to it may have been
      // taken away since, or the chat may have taken in outsiders).
      // (Under the very right it was done under: a chat's link taken away and made anew is another, and
      // what was done under the earlier one is not gone on from under the later. Where it was not
      // written down under which right (work from before it was), it is gone on from only in the
      // repository's own conversation, whose right is the same whenever: a chat's link now cannot be
      // shown to be the one there was then, and the work is to be handed over anew.)
      const on = repositoryNamed(left.repository);
      // (Asked of that very right. Where it cannot be found out just now, that is not a no: the task is started under it,
      // and asks again itself before it brings anything in, waiting until it can be found out; see TaskSandbox.)
      const expected = left.under === "unknown" ? "repo" : left.under;
      const now = expected !== undefined && on ? await standsUnder(env, work.brain, on, expected).then((said) => (said === "holds" ? expected : undefined), () => expected) : undefined;
      if (left.under !== undefined && now === undefined) {
        if ((await child.claimed()) === "there") {
          const now = await child.status();
          if ("phase" in now) return told(now as { phase: string; error?: string });
        }
        return { state: "refused", error: "what that earlier piece of work left cannot be gone on from here: it was on a repository, and this conversation is no longer let work on it as it was then (or it cannot be shown that it is). Nothing was started; hand this over as something new, and put what it needs to know in the brief" };
      }
      // What the earlier one left holds messages of the conversation that were attached to it, or to work before it: gone
      // on from only as work the Brain itself says carries them (it then answers for whether they still stand, asked
      // by the new task as those files are about to be brought to it). Where the Brain says nothing of the kind of
      // this work, it cannot be shown that they may still be had, and what was left is not brought anywhere.
      if (left.material && work.material === undefined) {
        if ((await child.claimed()) === "there") {
          const now = await child.status();
          if ("phase" in now) return told(now as { phase: string; error?: string });
        }
        return { state: "refused", error: "what that earlier piece of work left holds messages of the conversation that were attached to it, and it cannot be shown here that they still stand: it is not gone on from. Nothing was started; hand this over as something new, and put what it needs to know in the brief" };
      }
      // It works where the earlier one worked. Another repository is other work.
      const same = (url: string) => url.replace(/\.git$/, "").toLowerCase();
      if (repository !== undefined && (left.repository === undefined || same(repository) !== same(left.repository))) return { state: "refused", error: `that earlier piece of work was ${left.repository ? `on ${left.repository}` : "not on a repository"}: to go on with it leave repository null; for another repository hand this over as something new` };
      // Under what the earlier one came to hold what it holds goes with what it left, to the next and every one after.
      // (And that it holds attached messages goes with what it left, too, to the next and every one after.)
      // And on the others it was given, all of them: asked to go on with another list, it is other work.
      const others = (left as { others?: string[] }).others ?? [];
      const asked = beside(left.repository, work.options.repositories);
      const names = (list: string[]) => list.map((each) => repositoryNamed(each)).sort().join(",");
      // (Compared wherever a list was given at all, by what it names: one that comes to fewer, the first given again among
      // them, is another list. Left out, the earlier list is taken whole.)
      const given = Array.isArray(work.options.repositories) && work.options.repositories.length > 0;
      if (given && names(asked) !== names(beside(left.repository, others))) return { state: "refused", error: `that earlier piece of work was on ${[left.repository, ...others].filter(Boolean).map((each) => repositoryNamed(each)).join(" and ") || "no repository"}: to go on with it leave repositories null; for other repositories hand this over as something new` };
      const source = (left as { source?: "anyone" | "repo" | "link" }).source;
      seed = { from: work.continue_from, record: left.record, cwd: left.cwd, ...(left.repository ? { repository: left.repository } : {}), ...(others.length > 0 ? { others } : {}), ...(source ? { source } : {}), ...(now !== undefined ? { under: now } : {}), ...(left.material || work.material !== undefined ? { material: true as const } : {}) };
    }
    const others = beside(repository, work.options.repositories);
    const started = await child.start({ id: work.id, prompt: work.brief, repository: seed ? undefined : repository, ...(!seed && others.length > 0 ? { repositories: others } : {}), brain: work.brain, ...(work.by ? { requested_by: work.by } : {}), ...(work.lend !== undefined && !seed ? { lend: work.lend } : {}), ...(work.accept_by !== undefined ? { accept_by: work.accept_by } : {}), ...(work.bounds ? { bounds: work.bounds } : {}), ...(seed ? { seed: seed as never } : {}), ...(work.material !== undefined ? { material: work.material } : {}) });
    return told(started);
  },
  tell: (env, id, note) => env.TASKS.getByName(id).tell(note),
  told: (env, id, noteId) => env.TASKS.getByName(id).told(noteId),
  answer: (env, id, decision, reason, question, standing) => env.TASKS.getByName(id).answer(decision, reason, question, standing),
  decisionOn: (env, id, question) => env.TASKS.getByName(id).decisionOn(question),
  async standing(env, id) {
    return env.TASKS.getByName(id).claimed();
  },
  async cancel(env, id) {
    await env.TASKS.getByName(id).cancel();
    return "stopped";
  },
};
