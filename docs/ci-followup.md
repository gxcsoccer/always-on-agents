# GitHub CI notifications and diagnosis

[中文](ci-followup.zh-CN.md)

CI follow-up pins the full PR commit throughout diagnosis, approval and push. It accepts 40-digit SHA-1 and 64-digit SHA-256 object IDs and checks that both ends of a ref update use the same format.

Set `GITHUB_CI_FOLLOWUP` at deployment to enable signed CI readback for selected repositories. It defaults to an empty list. Use the registered tenant, canonical repository name, numeric repository ID and a fresh epoch for each activation.

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","mode":"on","wait_for":["test"]}]
```

Subscribe the webhook to `check_run`, `check_suite`, `workflow_run`, `status` and `pull_request`. The installation needs read access to pull requests, checks, commit statuses and Actions. Posting a diagnosis or recovery notice requires pull request write access.

A group can ask to receive CI notifications for a repository. A person can hand over a specific PR in its linked internal group or in a DM for a public repository. The service rechecks visibility before each delivery and updates the same card. With intake alone, private repositories require an eligible internal group.

Set `mode` to `on` to allow automatic diagnosis, or `off` for subscriptions and explicit handovers. Organization or repository `forbid` disables diagnosis and handovers. A failure can start one reporting conversation per PR and commit. The diagnostic agent receives the verified failed check names and can reply on the PR. The service buffers unmatched evidence for 24 hours. Recovery requires complete pages, the original failures and all `wait_for` checks passing or neutral, no new failures or running checks, and three quiet minutes.

## Enabling repair

Do not enable the `GITHUB_CI_REPAIR` push stage until the Worker can independently verify the proposed changes and all push safeguards in #448 pass.

`GITHUB_CI_REPAIR` defaults to an empty list. Add a separate entry matching the active tenant, repository name, numeric ID and epoch. Use `stage: "prepare"` to allow a sandbox to prepare a fix. Use `stage: "push"` to let it request approval on the original PR.

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","stage":"prepare"}]
```

With repair enabled, the service reads `.aoa/ci.md` from the default branch under an installation token with contents read access. The configuration supports `auto`, `wait_for`, `ignore`, `protected_paths` and `max_rounds`. A private DM handover requires GitHub sign-in and confirmation. The DM carries a generic progress link which checks repository access on each visit.

To send a commit, the system needs pull request write access for the proposal and contents write access for the approved push. The proxy verifies the repository, branch, old and new commits, changed paths, live writer, unedited PR question and reply, and outstanding vetoes. A claim can send one pack. A reply to the delivered group card can veto. Changing the stage or epoch invalidates existing push authority.

## How long CI records stay

The service reads each signal for 24 hours and recognizes a repeat delivery for seven days from first receipt, including across restarts and activations. A repeat within that window does not queue another GitHub read.

An open proposal keeps its patch, question and replies while its task can act. When it ends, the next cleanup removes those bodies. A small receipt prevents another question for the same task and request. It stays for at least seven days from cleanup and as long as the task exists. A consumed push also keeps its receipt while a CI round refers to that PR and commit, so another task cannot spend it again. The CI task binding stays with its task, including while a finished task can still be named for continuation.

The Brain uses its existing alarm to collect expired records in pages. A backlog schedules the next page even after CI intake has been disabled.
