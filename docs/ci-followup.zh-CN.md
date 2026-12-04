# GitHub CI 跟进

[English](ci-followup.md)

部署变量 `GITHUB_CI_FOLLOWUP` 按仓库启用签名事件读回，默认值为空列表。填写已登记的租户、仓库全名和 GitHub 数字仓库 ID。每次重新开启都使用新的 `epoch`，以免沿用上一次开启时暂存的失败。

```json
[{"tenant":"example","repo":"example/project","id":12345,"epoch":"pilot-1","mode":"on","fix":false,"push":false}]
```

这项配置让 Brain 读取 Checks、Commit Statuses 和 Actions，核对每个符合条件的开放 PR 并自动诊断。仓库的 `mode` 设为 `off` 时可使用订阅和明确交办。可选的安装层 `org` 接受 `on` 或 `forbid`。仓库可以设为 `on`、`off` 或 `forbid`。任一层设为 `forbid` 会关闭自动诊断和交办。通过部署配置的常规审核流程登记仓库。

GitHub App 需要订阅 `check_run`、`check_suite`、`workflow_run`、`status`、`pull_request` 和 `issue_comment`。读取需要 metadata、contents、pull requests、checks、commit statuses 和 Actions 的读权限。在 PR 上提问需要 pull requests 写权限。提交获批的修复需要 contents 写权限。服务按用途为单个仓库申请令牌。

可以在群里说「关注 example/project 的 CI 通知」，也可以交办「跟进 https://github.com/example/project/pull/12 的 CI」。发卡和更新前都要确认群仍为内部群且能看该仓库。交办跟随请求人和原对话。私聊交办私库时，确认和查看进展都需要当时用 GitHub 登录，私聊只收到通用卡片。

仓库建立开放 PR 索引，失败事件暂存 24 小时。同一 PR 的同一提交最多开启一次诊断。成功事件触发重新读取。只有持续三分钟没有新增检查、分页完整、原失败项和 `wait_for` 每项成功或 neutral、没有进行中的检查和新失败时，才报告恢复。证据不足时继续显示核验中。配置读取默认分支的 `.aoa/ci.md`。支持的 frontmatter 字段包括 `auto`、`wait_for`、`ignore`、`protected_paths` 和 `max_rounds`。

`fix` 允许在核实过的 PR head 上准备补丁。同时设置 `push` 后，出站代理才可为一次具体的快进推送在该 PR 提问。认领前重新验证仓库、分支、前后提交、PR 状态、批准人的当前写权限以及两条评论的编辑历史。签名 PR 回复可以批准。回复已送达的飞书卡片可以否决。证据不可读或意思不明确时继续等待。

Rystic 工作流使用一次性模拟仓库，验证原生 check 投递及重投，也签署具有 GitHub 结构的 suite 和 workflow 测试事件。Worker 通过模拟器的 API 核对 PR 和 CI 状态。
