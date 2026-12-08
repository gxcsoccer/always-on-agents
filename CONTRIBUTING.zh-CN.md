# 参与贡献

[English](CONTRIBUTING.md) | **简体中文**

感谢你考虑为这个项目做贡献。项目不大，它最重要的性质是：“谁能批准什么”的规则不能被话术绕过。欢迎各种改动；涉及这些规则的改动会被看得最仔细。

## 准备环境

```bash
pnpm install
pnpm check          # 样式检查、类型检查，然后运行控制台与 Workers 全套测试
pnpm check:console  # 仅改控制台或设计资产时的快速检查
```

测试在 Workers 运行时里运行，模型和沙箱容器用替身代替，所以不需要 Docker、密钥或网络。要在本地运行 agent，还需要一个兼容 Docker 的运行时和一个模型 API key，见 [README](README.zh-CN.md)。

### 本地测试缓存

使用 Node 22（22.18 及以上）、24（24.11 及以上）或 26 及更新版本时，`pnpm tasks workers-test`、`pnpm tasks console-test` 和 `pnpm tasks ci-test` 分别运行 Workers、控制台或合并测试套件，并缓存成功结果。首次运行会下载固定版本的 Vite+ 任务运行器。`pnpm --silent tasks --dry-run --json workers-test`（或 `console-test` / `ci-test`）可以查看缓存判断，`pnpm test:workers` 或 `pnpm test` 可强制实跑。`workers-test` 会忽略纯控制台 UI 与设计改动（根 `src/` 或 `test/` 运行时引用的模块除外），并将 `CONNECTOR_DECLARATIONS`、`TEAM_WORKFLOWS` 和 `RUN_OUTCOMES` 计入缓存键。类型检查仍是 `pnpm check` 和 `pnpm check:console` 的一部分。

### CI 分层与灰度组合矩阵

GitHub Actions 通过 `concurrency` 自动取消同一 PR 上已被新提交覆盖的旧运行以及非 `main` 分支上被覆盖的旧推送，同时保持 `main`、`merge_group` 与手动 `workflow_dispatch` 排队不取消（已预接 `merge_group`，未来如迁移到支持原生 Merge Queue 的 GitHub Organization 可直接启用）。前置的 `changes` 任务（`.github/ci/classify-changes.mjs`）会按改动路径决定本次 CI 范围：

- **纯文档 PR**：跳过 `static-and-console` 与 Workers 测试套件。
- **纯控制台/设计 PR**（不涉及根 `src/` 或 `test/` 运行时引用的控制台模块）：仅运行 `static-and-console`，跳过 Workers 测试套件。
- **普通 Workers PR**：运行一次 `static-and-console`、默认关闭开关的 `check` 任务，以及两个核心灰度组合（`run-outcomes-shadow` 和 `run-outcomes`）。
- **全量矩阵运行**：向 `github-integration` 或 `main` 的每次推送、`merge_group`、手动触发 `workflow_dispatch`、带有 `full-matrix` 标签的 PR，以及触及开关/灰度/工作流/CI 基础设施文件的 PR，都会运行 `static-and-console`、默认 `check` 以及 `.github/ci/classify-changes.mjs` 中 `MATRIX_COMBINATIONS` 定义的全部 12 个组合。

`check` 任务会在检查摘要中记录预计是否命中 `workers-test` 缓存，每次仍实跑 Workers 测试。失败用例附有带完整开关变量的本地复现命令，例如 `CONNECTOR_DECLARATIONS=github-read,github-write pnpm test:workers`（或 `pnpm check` 一并运行样式与类型检查）。连接器对照出现意外差异时，对应任务会失败。

任何部署只允许开启在 CI 中拥有独立任务的 `CONNECTOR_DECLARATIONS`、`TEAM_WORKFLOWS` 与 `RUN_OUTCOMES` 组合。单个开关单独通过，组合开启时仍可能失败。如果灰度需要尚未覆盖的组合，请先将其加入 `.github/ci/classify-changes.mjs` 的 `MATRIX_COMBINATIONS`，并写明对应的部署阶段。

PR 检查只覆盖其构建时所基于的基线提交；向集成分支推送同样会触发全量 CI。合并 PR 到集成分支后，请等待新 tip 的全量 CI 变绿再合并下一个 PR，或在合并前确认该 PR 的基线就是当前 tip。部署候选版本必须是经由 API 核实、该精确提交上的全量 CI 已完整通过的 tip。

### 测量 Workers 测试耗时

把 `AOA_TEST_TIMINGS` 设为 JSON 报告路径，Vitest 会记录每个用例的实际耗时。共用的 Brain 闹钟助手和 GitHub、飞书测试夹具还会记录闹钟与存储 RPC 的开始、结束时间，包含到对象的往返时间，单位均为毫秒。下面的命令用三个 worker 跑一次完整检查，并列出最慢的 20 个用例。

```sh
CI=true VITEST_MAX_WORKERS=3 CONNECTOR_DECLARATIONS=github-read-shadow AOA_TEST_TIMINGS=/tmp/aoa-tests.json pnpm check > /tmp/aoa-tests.log 2>&1
jq -r '[.testResults[] | .assertionResults[] | select(.duration != null)] | sort_by(-.duration)[:20][] | [.duration, .fullName] | @tsv' /tmp/aoa-tests.json
```

### 在本机演练升级和回滚

在已按锁文件安装依赖的工作树中，拉取两个待测版本并运行：

```sh
git fetch origin main github-integration
node e2e/upgrade-drill.mjs origin/main origin/github-integration
```

脚本依次启动旧版、候选版，再启动旧版，三次共用同一份临时 SQLite 数据。传入两个提交 SHA 可以重跑同一次对比。三个进程共用当前工作树的 Wrangler 和依赖，飞书、GitHub 和模型使用本地替身。脚本用 SQL 构造切换前的旧提醒和排队任务，手动触发生产代码中的定时处理，核对发送次数、回执、待办状态，以及回滚后能否写入新消息。升级时若已结束的一次性提醒仍有旧答复待发，原群应收到一条说明。若曾尝试发送且结果未知，说明会提示无法确认送达，需要时可以再问一次。旧答案被拦下且原群没有收到说明时，脚本打印 `FINDING`，跑完回滚检查再以退出码 1 结束。其他断言失败会停在出错步骤。

## 提交 PR 之前

- `pnpm check` 通过，并且退出状态为 0（仅改控制台或设计资产且不涉及根 `test/` 运行时引用模块时，可运行 `pnpm check:console`）。每个用例都通过的一次运行仍然可能是失败的（一个未处理的异常就会这样），请看退出状态，不要只看通过数。
- 新的行为有对应的测试。凡是决定“某个动作是否被允许”的逻辑，除了测批准，也要测各种拒绝。
- 文档描述的是代码现在的行为。中英文文档并排维护（`*.md` 和 `*.zh-CN.md`），请两份都更新；做不到的话，在 PR 里说明哪一份没有改。

修改连接器包对应的宿主适配器或负责批准发送的模块后，运行 `node .github/ci/github-adapter-digest.mjs --write` 更新源码摘要，并将摘要一起提交。处理涉及这些文件的合并冲突后也要重新生成。运行 `pnpm typecheck` 可验证摘要。

## 代码的写法

- **注释写为什么，不写做了什么。** 这里大多数函数都带着一句话，说明它背后的决定。请保持这个习惯，尤其当原因是某次实际观察到的故障时。
- **授权由代码判定，依据是事件的 principal，绝不依据消息文本，也绝不交给模型。** 如果某个改动让决定取决于消息说了什么，就应该从当事人自己的那条消息里读出来（见 `readDecision`），拿不准时一律拒绝。
- **不因为“自称来自哪里”就信任任何东西。** connector 先验证请求，再相信其中的字段。沙箱里的 worker 对自己的描述是信息，不是事实。
- **工具的每个副作用都是幂等的**，以工具调用 ID 为键，因为 run 在崩溃后可能被重新进入。
- **日志和状态里只放固定的词和数字**，不放来自外部的文本。
- 不随意新增运行时依赖；要加的话请在 PR 里说明理由。

## 只有对着真实服务才会暴露的问题

测试把网络换成了替身。有些故障只在部署之后才出现过，例如 Workers 的 `fetch` 不接受的某个选项，或者 WebSocket 的帧以另一种形式到达。如果你的改动涉及 connector、出站代理或沙箱，请在 PR 里说明你是否对着真实服务试过。

## 控制台交互改动

在本机具备 Ego Lite 及其 Chromium 浏览器时运行 `pnpm console:verify-controls`。该检查会构建控制台、启动本地示例工作区，并在桌面与手机宽度下依次验证亮暗主题中的控件状态。无头 Workers CI runner 不安装 Ego Lite。请在 PR 中一并记录提交 SHA、命令与退出状态，并与 `pnpm check:console`（或 `pnpm check`）结果一同附上，截图也请使用该示例工作区。

## 报告缺陷和提出改动

请提 issue。对于缺陷，最有用的报告会写清你做了什么、期望什么、实际发生了什么；如果方便，附上 `GET /v1/admin/scopes/:scope` 返回的作用域状态（请先检查里面有没有不便公开的内容）。

安全问题不要发在公开的 issue 里，见 [SECURITY.md](SECURITY.md)。

## 许可证

提交贡献即表示你同意你的贡献以 [MIT 许可证](LICENSE)发布。
