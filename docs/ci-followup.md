# GitHub CI follow-up

[中文](ci-followup.zh-CN.md)

The deployment setting `GITHUB_CI_FOLLOWUP` selects the repositories that use signed CI readback. Its default is an empty list. Use the registered tenant, canonical repository name and GitHub's numeric repository ID. Give each activation a fresh epoch. The epoch separates buffered failures across rollouts.

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","mode":"on","fix":false,"push":false}]
```

With this entry the Brain reads Checks, Commit Statuses and Actions, correlates every matching open PR and can start diagnosis. Set `mode` to `off` to use subscriptions and explicit handovers alone. The optional installation-level `org` accepts `on` or `forbid`. A repository can set `on`, `off` or `forbid`. A prohibition at either level disables handovers and automatic diagnosis. Provision rollout entries through the deployment's normal configuration review.

Enable the four webhook subscriptions `check_run`, `check_suite`, `workflow_run` and `status`, together with `pull_request` and `issue_comment`. The installation needs read access to metadata, contents, pull requests, checks, commit statuses and Actions. Writing a proposal requires pull request write access. Sending an approved commit requires contents write access. Both use tokens issued for that repository.

A group can ask “Notify this chat about CI in example/project”. A person can ask “Follow CI on https://github.com/example/project/pull/12”. Each notified group must still be internal and able to see that repository when a card is sent or updated. An explicit handover stays with the requester and original conversation. For a private repository in a direct message, the confirmation and progress page require a live GitHub login. The direct message carries a generic card.

The Brain buffers failures for 24 hours while indexing open PRs. A failure starts at most one diagnostic conversation per PR and commit. A success triggers readback. Recovery requires three quiet minutes, complete pages, no running or newly failed checks, and success or neutral for every original failure and every entry in `wait_for`. Unknown evidence leaves verification open. Rules come from `.aoa/ci.md` on the default branch. Supported frontmatter fields are `auto`, `wait_for`, `ignore`, `protected_paths` and `max_rounds`.

`fix` permits a repair task on the verified PR head. Also setting `push` allows the outbound proxy to ask on that PR about one proposed fast-forward. Before claiming it, the service checks the original and new commit, repository, ref, current PR, writer and both comment edit histories. A signed PR reply can approve. A reply to the delivered chat card can veto. An unavailable read or uncertain interpretation leaves the push pending.

The Rystic workflow runs against a disposable simulator. It exercises native check delivery and redelivery and also signs representative suite and workflow envelopes. The Worker reads the simulator's PR and CI state to decide what reaches the Brain.
