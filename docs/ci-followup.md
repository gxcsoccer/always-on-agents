# GitHub CI notifications and diagnosis

[中文](ci-followup.zh-CN.md)

Set `GITHUB_CI_FOLLOWUP` at deployment to enable signed CI readback for selected repositories. It defaults to an empty list. Use the registered tenant, canonical repository name, numeric repository ID and a fresh epoch for each activation.

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","mode":"on","wait_for":["test"]}]
```

Subscribe the webhook to `check_run`, `check_suite`, `workflow_run`, `status` and `pull_request`. The installation needs read access to pull requests, checks, commit statuses and Actions. Posting a diagnosis or recovery notice requires pull request write access.

A group can ask to receive CI notifications for a repository. A person can hand over a specific PR in its linked internal group or in a DM for a public repository. The service rechecks visibility before each delivery and updates the same card. Private repositories require an eligible internal group.

Set `mode` to `on` to allow automatic diagnosis, or `off` for subscriptions and explicit handovers. Organization or repository `forbid` disables diagnosis and handovers. A failure can start one reporting conversation per PR and commit. The diagnostic agent receives the verified failed check names and can reply on the PR. The service buffers unmatched evidence for 24 hours. Recovery requires complete pages, the original failures and all `wait_for` checks passing or neutral, no new failures or running checks, and three quiet minutes.
