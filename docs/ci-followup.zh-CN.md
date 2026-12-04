# GitHub CI 通知与诊断

[English](ci-followup.md)

部署时用 `GITHUB_CI_FOLLOWUP` 选择接入签名 CI 事件的仓库，默认为空列表。每项填写已登记的租户、完整仓库名、GitHub 数字仓库 ID 和本次启用的 epoch。

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","mode":"on","wait_for":["test"]}]
```

Webhook 订阅 `check_run`、`check_suite`、`workflow_run`、`status` 和 `pull_request`。安装需要 PR、检查、提交状态和 Actions 的读取权限。在 PR 发布诊断或恢复通知需要 PR 写权限。

群可以订阅仓库的 CI 通知。用户可以在已关联仓库的内部群里交办特定 PR，公开仓库也可以在私聊交办。每次发卡和更新前都会重新检查可见性，后续状态更新到同一张卡。私有仓库的交办需要在有权查看它的内部群进行。

`mode` 设为 `on` 可自动诊断，设为 `off` 则通过订阅和明确交办使用。组织或仓库设为 `forbid` 会禁止诊断和交办。同一 PR 和提交的失败最多启动一次诊断。诊断会话收到已核实的失败检查名，可以在 PR 上回复。未匹配到 PR 的事件暂存 24 小时。检查列表完整、原失败项和 `wait_for` 指定项均成功或为 neutral、无新失败或进行中检查，并且连续三分钟没有新增检查后，才会报告恢复。
