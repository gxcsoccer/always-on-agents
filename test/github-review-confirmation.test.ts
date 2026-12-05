import { assertConnectorParity } from "./assert-connector-parity";
import { beforeEach, describe, expect, it } from "vitest";
import { model, say } from "./helpers";
import { PRIVATE, world, rowsOf, someone, done, authorised, setupGithubWorld } from "./github-world";
import { useReviewRequests, useProposalReplies } from "./github-issue-fixtures";

beforeEach(setupGithubWorld);

assertConnectorParity();

describe("asking for reviews in a person's name, and a timer doing it as whoever set it (RFC #243)", () => {
  const { requests, writesJudged, member, posts } = useReviewRequests();

  describe("authorised as a trusted colleague would be (docs/design/writes-like-a-colleague.zh-CN.md)", () => {
    const { proposes, carries, lastSent } = useProposalReplies({ requests });

    it("a 确认 that replies to no proposal, or to someone else's, or to a proposal taken back, does nothing (§5.2, §5.6, §5.9)", async () => {
      const { ann, group } = await member("oc_col_not");
      model.replies(...done("在看"));
      await group.says("在吗");
      const plain = lastSent();
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("没有"));
      await group.replies(plain, "好");
      expect(posts()).toHaveLength(0);
      // Her proposal; another member says 确认 to it: not hers to accept.
      model.replies([proposes({ reviewers: ["bob"] }, "rv_q")], [carries("proposal_rv_q")], [say("")]);
      await group.says(`给 ${PRIVATE} 的 PR 看看谁合适`);
      const proposal = lastSent();
      const bea = someone();
      world.repos.set(PRIVATE, { ...world.repos.get(PRIVATE)!, members: [ann.account, bea.account] });
      await authorised(bea);
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("不是你的"));
      await bea.at("oc_col_not").replies(proposal, "确认");
      expect(posts()).toHaveLength(0);
      // The proposal's message taken back: her 确认 does nothing.
      const subject = (await rowsOf(group.stub, "SELECT said_subject FROM proposals WHERE id = 'proposal_rv_q'"))[0].said_subject;
      await rowsOf(group.stub, "INSERT OR REPLACE INTO revisions (subject, revision, deleted, holder) VALUES (?, 1, 1, '')", subject);
      model.replies([requests({ reviewers: ["bob"] })], writesJudged({ via: "accepted_proposal", keep: "all", repo: PRIVATE }), ...done("撤回了"));
      await group.replies(proposal, "确认");
      expect(posts()).toHaveLength(0);
    });
  });
});
