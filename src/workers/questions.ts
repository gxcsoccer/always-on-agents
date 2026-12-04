/**
 * What a worker may ask people to approve, in the shapes the Brain reads: for any worker, and
 * kept apart from every worker's own code so that the Brain needs none of it.
 */
import { isCommitId, isGitObjectId } from "../git-object-id";

/** One change to a branch or tag that a push would make. */
export interface RefUpdate {
  ref: string;
  old: string;
  new: string;
}

/**
 * Whether a push is the kind that may be approved for the rest of a task: updates or creations of
 * branches only. A tag, a deletion, or anything mixed with one is always asked about by itself.
 */
export function standingEligible(refs: RefUpdate[]): boolean {
  const width = refs[0]?.old?.length;
  return width !== undefined && refs.every((r) => /^refs\/heads\/[^\s]+$/.test(r.ref) && isGitObjectId(r.old, width) && isCommitId(r.new, r.old.length));
}
