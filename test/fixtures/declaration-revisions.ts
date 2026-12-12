/**
 * Semantic contract snapshots for every compiled connector declaration in `declarationBundles`.
 *
 * Active workflows remain running across non-breaking implementation deploys (same connector,
 * kind, key, semantic `revision`, non-escalating tier, and compatible identities). To ensure a
 * real behavioural change to a declaration's schema, model-facing description, tier, identities,
 * routes, or playbook text can never slip past re-confirmation, `test/declaration-revisions.test.ts`
 * compares every live declaration's semantic digest against this file:
 *
 * - Bug-only adapter fixes do NOT change any digest here -> CI passes and workflows stay active.
 * - Semantic changes MUST bump `revision` in the connector bundle first, then update this map.
 */
export type DeclarationRevisionSnapshot = {
  revision: number;
  semanticDigest: string;
};

export const DECLARATION_REVISIONS: Record<string, DeclarationRevisionSnapshot> = {
  "github:channel:repository": {
    revision: 1,
    semanticDigest: "6866ec001fc8c19ba46d6931669f5a9cc6f1b9cffde64d6a1d2f227e5637fed0",
  },
  "github:connection:account": {
    revision: 1,
    semanticDigest: "93e5547446666becd3a1137d38caa7aee58184686964b0f96ceb11810b9e8670",
  },
  "github:skill:ci-follow-up": {
    revision: 1,
    semanticDigest: "ccd71156c97f9dc5cdcced89fd732b3fc2727440a6e1a2db352565f6ab90ef97",
  },
  "github:skill:issue-triage": {
    revision: 1,
    semanticDigest: "37f6e33a1b4c54b2c9a712e2ae849a31f4ceec114c0242bb608fa642101f371f",
  },
  "github:skill:pr-review": {
    revision: 1,
    semanticDigest: "294a2a338ff5e8e1f099df434ed0df356ead632ddb0e4b356b2e7dd130578d88",
  },
  "github:skill:release-notes": {
    revision: 1,
    semanticDigest: "e97baf969758ea513292298121844b15f589c7410738716423d880b96cdc145d",
  },
  "github:skill:repository-work": {
    revision: 1,
    semanticDigest: "4c85aa1a94da5590de388aabc12f48eb5488dafb599e3c78283ed3218dbe4f82",
  },
  "github:tool:assignees.add": {
    revision: 1,
    semanticDigest: "0f2b15f2e567300d1a7dcafa1fdf0cf8c92fad9eb5c0ee1b58d8963d861266dd",
  },
  "github:tool:assignees.remove": {
    revision: 1,
    semanticDigest: "b7360377d7e71e75eaa93e8cdf49e4bdeb0e7c6d83ec6f2405e61387aa11a056",
  },
  "github:tool:commit.signed": {
    revision: 1,
    semanticDigest: "323476b05766545787398ccc261ecae5caaa7f2d16956a589ed2dff0361d47dd",
  },
  "github:tool:github_api": {
    revision: 1,
    semanticDigest: "cdf58abf75b99752a12262c0afe8da141e27f27025e9e43f5630a0b03a263167",
  },
  "github:tool:github_comment": {
    revision: 1,
    semanticDigest: "7a67deffc2c38b7552dfa719625bab7f8fcfdeff247cc264595532bdb6eb540d",
  },
  "github:tool:github_create_issue": {
    revision: 1,
    semanticDigest: "db2498bf22b98aea3979703d32bca84105e132d5077530a7c1a4c9f3ce784faa",
  },
  "github:tool:github_read": {
    revision: 1,
    semanticDigest: "3a2d9bac82a34ebf0efacad5d4e4f3c9e886dac25fded2ff20ed74650610a03e",
  },
  "github:tool:github_ready_pr": {
    revision: 1,
    semanticDigest: "ca194fe739d33e617c761b5f52f9f76fa3092e8c91ee7ec4c98dfc05d9e1b35c",
  },
  "github:tool:github_request_reviewers": {
    revision: 1,
    semanticDigest: "da938b32a14b3457add4cd7588e8e44a1c3c83da2d277f9511553c6e893aabdb",
  },
  "github:tool:github_undo": {
    revision: 1,
    semanticDigest: "f16c8497e47de3c77d51089fe62b9266eeebbeb9be2c3b43a264a18272429e07",
  },
  "github:tool:issue.state": {
    revision: 1,
    semanticDigest: "5df017174ea4d6650664f1ad0710c41cf4c927975970ee390d393fd04b8280a2",
  },
  "github:tool:labels.add": {
    revision: 1,
    semanticDigest: "93d4e0310e982e0abd3b19fa82bda9606ba5b754879b205915e21cd2ad1f8886",
  },
  "github:tool:labels.remove": {
    revision: 1,
    semanticDigest: "7cf39bffcd393373eed49b871dd4a470ed2e01dcb0f78544d6ac0f3325d820e0",
  },
  "github:tool:pull.merge": {
    revision: 1,
    semanticDigest: "aab02840f26115597974faee17d1a95ae8f323434b58e0e01b69c277b8618c3c",
  },
  "github:tool:review.approve": {
    revision: 1,
    semanticDigest: "ddd32f215b8591c0c855d498ade4d94cc3f6239c4112bfff6583d693482dfe2f",
  },
  "github:tool:review.request_changes": {
    revision: 1,
    semanticDigest: "84826680d8bbc20373ef5b75bab3d7101eb5236b451224b6a2160980c39c4c9f",
  },
  "github:trigger:ci.check_run": {
    revision: 1,
    semanticDigest: "60d80010307323c6bd2de848f26f322695856c6cf23a72deebcf35fc2f97a3f0",
  },
  "github:trigger:ci.check_suite": {
    revision: 1,
    semanticDigest: "91d3eb167fe6b9450c702cef657b983b769f544b8e311a5bedf6e42eafb024e5",
  },
  "github:trigger:ci.status": {
    revision: 1,
    semanticDigest: "7122f54965a12e8726e89158487883d3ed9bb303bd6da9a08c915a12b65405c5",
  },
  "github:trigger:ci.workflow_run": {
    revision: 1,
    semanticDigest: "7b2440caf974739fd8cd078b37f8d25fe6b4e2bfeed3e6c71695df2e666d1a5b",
  },
  "github:trigger:mention.comment": {
    revision: 1,
    semanticDigest: "3328e14bd2e7e41fd25ad631a8493c002312b96b48dd1dd98d66b4d41f25ec09",
  },
  "github:trigger:mention.issue": {
    revision: 1,
    semanticDigest: "f246277baddabffacfad8727bcd1ba8cdf44da1026072498ef7db99a78315a58",
  },
  "github:trigger:mention.line": {
    revision: 1,
    semanticDigest: "5f871b4d41762204ec39317b141ba38068fd5d22936a5f4350ca9b33b8bba779",
  },
  "github:trigger:mention.pr": {
    revision: 1,
    semanticDigest: "69e6a2c92c621c509c200ed6d67c5957729677ae0bff5561e6ace951cf813ab1",
  },
  "github:trigger:schedule.once": {
    revision: 1,
    semanticDigest: "35b9ba68cc25b1023283b8c30f613eaed97717f2f9498d64dfe814603cf1536c",
  },
  "github:trigger:schedule.recurring": {
    revision: 1,
    semanticDigest: "962c444b6fcf575127da4874a2c33304e0ad829d33c5c4fda322d100b41cced4",
  },
  "github:trigger:watch.issue": {
    revision: 1,
    semanticDigest: "a8d1361df96632bc0334ddd79199fe7c24015206866e56783df36eeff067fbe8",
  },
  "github:trigger:watch.issue.comment": {
    revision: 1,
    semanticDigest: "cd53c1c5b1532c86895811afec6f55e58b6d77be9b64f478581a612714308deb",
  },
  "github:trigger:watch.issue.state": {
    revision: 1,
    semanticDigest: "5001013910facfcb596cc63eb9b793462e1ccf1929992289ee897cbe9530eed7",
  },
  "github:trigger:watch.pr": {
    revision: 1,
    semanticDigest: "8e04b7cc06b63e0062b6a716e4e3084706313178067b08ec5f7dba6e892efd77",
  },
  "github:trigger:watch.pr.comment": {
    revision: 1,
    semanticDigest: "9214f4824367e7f440c877b0c9156813f03c66f10b317d73d42babb890315764",
  },
  "github:trigger:watch.pr.line": {
    revision: 1,
    semanticDigest: "92e7f17235b3dadf8ac673351e1b9792d528874312351f0f15aa00aa1d4ab123",
  },
  "github:trigger:watch.pr.request": {
    revision: 1,
    semanticDigest: "d5ab673dddf14f78db41cbf760535cab45df843b98238ede7ce0f712642b7aac",
  },
  "github:trigger:watch.pr.review": {
    revision: 1,
    semanticDigest: "bbddb3832d5cfd19cd4eb57d9cba5924dc9c2cffae12315fd09bdc78cd66bb29",
  },
  "github:trigger:watch.pr.state": {
    revision: 1,
    semanticDigest: "4284c132f8bc15e72f7751816009931cfeae8c5bac3f419f2a6882e9da0efe14",
  },
  "gitlab:channel:projectEvents": {
    revision: 1,
    semanticDigest: "7a739b38f27caa3529f24a3ab257b538be1a1bbb1ff82aa5ad66497d1c09aa96",
  },
  "gitlab:connection:projectAccess": {
    revision: 1,
    semanticDigest: "89f2cf1f8beb9e6b4711707a44f42965b6332574ca1ca2866e80870217c1c6e4",
  },
  "gitlab:skill:summariseChanges": {
    revision: 1,
    semanticDigest: "e2483ef3164c6714e6f0e41d3f7a337c49f0297e957c9a15771cac71a006bdb8",
  },
  "gitlab:tool:mergeRequest.read": {
    revision: 1,
    semanticDigest: "e38308c896c4054418bb498fea336173d2bfcd1ed109ac5c2138f54981fecab3",
  },
  "gitlab:trigger:mergeRequest.changed": {
    revision: 1,
    semanticDigest: "893b0a3ac8ab70e883219a302c484723a29cd7432baee06e9d1521dad20309c7",
  },
};
