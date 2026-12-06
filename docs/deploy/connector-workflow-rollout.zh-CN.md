# GitHub 声明和团队工作流上线手册

[English](connector-workflow-rollout.md) | **简体中文**

开始时由原处理程序承接流量。每次切换一项决策，先在隔离的测试 Worker 上验证，再在生产 Worker 上按相同顺序放量。阶段开关对目标 Worker 整体生效。在生产 Worker 上建测试群，也会与其他群共用开关。进入相应生产阶段前，先完成下文的测试环境验收。

## 设置阶段开关

从已部署且已评审的提交建立干净的工作树。记录提交 SHA、当前 Worker 版本、线上三个阶段开关的实际值，以及最近验收通过的阶段。核对目标配置的其他变量、存储和容器绑定均与现网一致。将 `ROLLOUT_CONFIG` 设为目标 Worker 独立 Wrangler 配置文件的绝对路径。仓库自带的配置没有定义 staging 环境。初始阶段将 `CONNECTOR_DECLARATIONS` 和 `TEAM_WORKFLOWS` 置空，`RUN_OUTCOMES` 设为 `off`（未设置时也为 `off`）。如果目标已部分放量，从实际值匹配且已验证的那一行继续。

在同一终端定义以下函数。每次部署都会明确写入三个文本变量，保留其他远端变量，并跳过容器更新。前两个参数为空时采用默认行为，第三个参数填写 `off` 或 `record`。把新值记入目标环境的部署配置，保证下次常规部署延续这个阶段。[Worker 配置](../../wrangler.jsonc) · [部署与 Durable Object 版本交接](../operations.zh-CN.md#部署)

```sh
SHADOW='github-read-shadow,github-write-shadow,github-triggers-shadow'
READ='github-read,github-write-shadow,github-triggers-shadow'
WRITE='github-read,github-write,github-triggers-shadow'
LIVE='github-read,github-write,github-triggers'

stage() {
  pnpm exec wrangler deploy --config "${ROLLOUT_CONFIG:?}" --keep-vars \
    --containers-rollout none \
    --var "CONNECTOR_DECLARATIONS:$1" --var "TEAM_WORKFLOWS:$2" \
    --var "RUN_OUTCOMES:${3:?use off or record}"
}
```

各阶段还需记录以下变量的实际值。两个 CI 开关均在目标 Wrangler 配置中填写 JSON 数组，每次启用使用新的 epoch。[CI 配置与示例](../ci-followup.zh-CN.md)

| 变量 | 默认值 | 用途 |
| --- | --- | --- |
| `GITHUB_CI_FOLLOWUP` | 空列表 | 按租户、仓库全名、数字仓库 ID 和 epoch 接收签名 CI 事件。`mode` 设为 `off` 时可显式交办，设为 `on` 时自动诊断。 |
| `GITHUB_CI_REPAIR` | 空列表 | 单独控制仓库 CI 服务。同一仓库和 epoch 匹配后，`prepare` 允许在沙箱准备补丁，`push` 允许在 PR 上请求批准。本次报告验收保留空列表。 |
| `WATCH_FILTER_MODEL` | 未设置 | 指定后，在常规通知判断前先用该模型筛选仓库关注事件。 |
| `INTENT_MODEL` | `BRAIN_MODEL` | 选择用于判断 GitHub 操作意图和审批回复的模型。 |
| `STRICT_TRANSITIONS` | 关闭 | 设为 `1` 时，GitHub 写操作遇到非法状态迁移会抛错。默认保留原步骤。 |

## 何时推进，何时回退

在 Worker 能独立核验拟推送的改动、且 #448 中的各项推送保护均通过验收前，禁止启用 `GITHUB_CI_REPAIR` 的 `push` 阶段。

在 #449 的六项工作流派发要求全部通过验收前，禁止启用 `TEAM_WORKFLOWS=dispatch`（阶段 5 和 6）。其中包括恢复中断的写入，以及限制重试次数。

表中时间是本手册**建议的最短观察期**，从目标开始运行新版本算起。还没出现表中要求的流量，就延长观察。每阶段都检查下节的信号。出现无法解释的差异或缺少验证证据时，停在当前阶段。消息发错群、未经批准就写入或重复发送时，立即执行该行的回退命令。

| 阶段 | 执行 | 最短观察期与通过条件 | 一条命令退回上一阶段 |
| --- | --- | --- | --- |
| 1 · 三类操作全部比对 | `stage "$SHADOW" '' off` | 24 小时。覆盖一次获准读取、一次拒绝读取、一次需审批决策的写入、一次评审通知和一次定时触发。核对原处理程序给出的结果和次数，三类比对均一致。 | `stage '' '' off` |
| 2 · 启用声明读取 | `stage "$READ" '' off` | 24 小时。有权者能在指定位置收到结果，失去权限后不再披露。写入与触发器继续在影子模式下比对一致。 | `stage "$SHADOW" '' off` |
| 3a · 启用声明写入 | `stage "$WRITE" '' off` | 24 小时。覆盖一次低影响测试写入和一项需审批的提案。无权者回复后没有写入。合格者批准后重投同一事件，平台只出现一次操作，并有对应回执。 | `stage "$READ" '' off` |
| 3b · 启用声明触发器 | `stage "$LIVE" '' off` | 24 小时，且至少覆盖所观察定时器的一个完整周期。核对评审事件、重复投递、定时触发和停止。关注与定时任务都保留原设置人和目的地，到接收处核对次数。 | `stage "$WRITE" '' off` |
| 4 · 启用被动工作流定义 | `stage "$LIVE" shadow off` | 24 小时。在测试环境核对锁定版本的预览和一次有效确认。过期或由其他人作出的确认不能激活。工作流的模型轮次与发送次数均为零。 | `stage "$LIVE" '' off` |
| CI 事件接入 · 隔离测试 Worker | 在目标配置的 `GITHUB_CI_FOLLOWUP` 中添加测试仓库，使用新的 epoch 和 `mode: "off"`；将 `GITHUB_CI_REPAIR` 设为 `[]`，重新执行阶段 4。 | 确认收到该仓库的签名失败事件，记录提交和检查名。阶段 5 继续关闭修复。 | 还原目标配置中原有的两个 CI 变量，再执行阶段 4。 |
| 5 · 调度已确认的工作流 | `stage "$LIVE" dispatch off` | 48 小时，覆盖 UTC 跨日。生产开启调度前，先在隔离测试 Worker 验收评审和 CI 工作流。核对同一时间窗里重复的评审加一次 CI 失败只启动一个逻辑轮次，每次失败只发送一份报告且没有修复推送，停止后不再发送，并核对回执与跨日额度记账。 | `stage "$LIVE" shadow off` |
| 6 · 记录运行并开放停止接口 | `stage "$LIVE" dispatch record` | 在测试群完成一次请求，再由有权者从运行面板停止另一条可停止的运行。核对两条运行各自的结果、停止后的执行状态，以及无权者读取时的 404。 | `stage "$LIVE" dispatch off` |

第 6 阶段单独启用 `RUN_OUTCOMES=record`。退回 `off` 后，后续请求不再生成新的运行记录，运行详情和停止接口都返回 404。工作流仍处于 `dispatch`；已受理的停止继续生效，未完成的取消请求继续处理。已有运行和 span 仍会按 30 天期限清理，包括仅有工作流记录的会话。[运行与停止接口](../../src/run-panel-route.ts) · [停止与回退测试](../../test/turn-stop.test.ts)

回退会改变后续工作的处理路径。已经发出的消息、仓库写入和回执会保留。操作已被认领或投递结果未知时，先由原处理方查询平台回执，再决定下一步。保留操作记录和工作流代次。[声明模式与回退](../design/connector-manifest.zh-CN.md) · [工作流生命周期](../design/team-workflows.zh-CN.md)

## 观察哪些信号

执行用例时运行 `pnpm exec wrangler tail --config "${ROLLOUT_CONFIG:?}" --format json`，用已留存的 Worker 日志覆盖完整观察期。记录阶段、UTC 时段、提交、用例次数和结果。上线报告中只保留脱敏证据，消息正文与私有标识留在原系统。

| 信号 | 含义和处置 |
| --- | --- |
| `connector_authority: "shadow"` 或 `connector_policy: "shadow"` | 两者都是 JSON 字段。权限判断有差异时可能带 `mismatch: true`，也可能是 `live` 和 `shadow` 的值不同。策略比较会记下不同的决策和操作层级。出现 `observer_failed`，说明这次比较缺证。推进前复验相同的拒绝或批准场景。[权限分发](../../src/connectors/github-dispatch.ts) · [权限比对](../../src/connectors/github-authority-shadow.ts) · [策略比对](../../src/connector-policy.ts) |
| `event: "trigger_shadow_mismatch"` 或 `"trigger_shadow_error"` | 查看记录的环节（关注、定时器、探测或预算）。异常或声明目录加载失败也意味着未能证明一致。在测试环境重现对应事件或定时触发，再核对实际结果。[触发器比对](../../src/connector-triggers.ts) · [GitHub 触发器适配](../../src/connectors/github-trigger-dispatch.ts) |
| `event: "invalid_connector_declarations"` | 未知项、列表中的空项或同一类重复配置，会让**全部三类**声明分发退回原路径。解析器在每个 Worker isolate 里只报一次，带 `fallback: "native"`。先恢复上一行配置，改好列表，再复验相关场景。[开关解析器](../../src/connectors/github-dispatch-modes.ts) |
| 当前工作流状态 `paused`，带 `reason` | 通过有权访问的工作流接口读取当前代次。`grant_revoked` 表示所需授权已失效，核对设置人、资源及授权。`hop_limit` 表示连续触发超过配置上限，检查触发链和回执。恢复需要新的预览和合格者确认。因预算等待的轮次会等额度可用，`awaiting_receipt` 要查询投递回执，这两种情况分别处理。[工作流状态](../../src/brain/team-workflows.ts) · [调度实现](../../src/brain/workflow-dispatch.ts) |

## 生产前的测试环境验收

### 配置隔离测试 Worker 的工作台

在测试目标的 Wrangler 配置中启用 `GITHUB_CAPABILITY_GUIDANCE=1`，将 `vars.GITHUB_CAPABILITY_GUIDANCE` 设为字符串 `"1"`。在工作台对一个有权访问的已连接仓库查询 readiness，核对返回的权限或事件证据。未设置为 `1` 时，该仓库的动作会返回 `unknown / capability_guidance_disabled`。该配置独立于生产放量阶段。[就绪度判断](../../src/connectors/github-readiness.ts)

配置 `WEB_GOOGLE_CLIENT_ID` 和 `PUBLIC_ORIGIN`，将测试工作台的完整来源登记为 Google 登录客户端允许的来源。保持 `web` 连接器启用（`CONNECTORS_OFF` 中不含 `web`）。用 `pnpm console:build` 构建控制台，按仓库配置将 `apps/console/dist` 绑定到同一 Worker 的 `ASSETS`，使页面和 API 共用 `PUBLIC_ORIGIN`。[Worker 配置](../../wrangler.jsonc) · [网页工作台试点](../operations.zh-CN.md#网页工作台试点)

用受邀测试成员登录，对以下路径使用同源会话 Cookie。相对于 `/v1/web/agents/{agent}/`，检查 `connectors/github/readiness?repository=owner/repo`、`connectors/github/authorizations` 和 `workflows`。未关联身份的普通网页成员看到空的飞书来源授权列表是预期结果。[浏览器会话接口](../operations.zh-CN.md#浏览器会话访问-agent-接口)

第 6 阶段用完整网页身份已列入测试租户 `connector_admins` 的成员检验成功路径。用 `GET runs/{id}?scope=…` 读取已记录的聊天轮次；对仍在运行且 `can.stop` 为真的聊天轮次，向 `POST runs/{id}/stop?scope=…` 提交 `expected_revision`，值取面板当前的 `revision`。换用未关联的普通网页成员读取同一受保护轮次，应返回 404。POST 和 DELETE 需要同源 `Origin`、`X-AOA-Web: 1` 和 `Content-Type: application/json`。

身份关联 #320 的 A 阶段合入后将增加一个开关，届时再补入阶段表。[身份关联 RFC](https://github.com/gxcsoccer/always-on-agents/issues/320)

部署后运行 `pnpm console:verify-origin "$PUBLIC_ORIGIN"`，核对工作台实际使用的字体、预加载地址和许可文件。

### 先用测试数据演练

执行 `CONNECTOR_DECLARATIONS=github-read,github-write,github-triggers TEAM_WORKFLOWS=dispatch RUN_OUTCOMES=record pnpm exec vitest run test/workflow-dispatch.test.ts test/team-workflows.test.ts test/github-operations.test.ts test/declared-triggers.test.ts test/workflow-dogfood-api.test.ts test/web-workbench.test.ts test/run-outcomes.test.ts test/turn-stop.test.ts`。Workers SQLite、模型轮次驱动逻辑和审批处理程序在本地真实运行，输入信号、模型答复和平台投递采用模拟响应。CI 覆盖各项独立影子模式和部分启用组合。阶段表中的混合配置要在测试 Worker 上逐项验收。[CI 矩阵](../../.github/workflows/ci.yml)

需要演练签名事件时，按本地指南启动 GitHub 模拟器，再用它的实际端口运行 `RYSTIC_PORT=8080 E2E_SCRIPTED_MODEL=1 pnpm e2e rystic-setter-watch`。仓库、飞书和模型均为模拟。该用例验证设置关注和重投新建 PR 的事件。[本地端到端指南](../local-runtime-e2e.zh-CN.md)

### 群里设关注 → 收到评审 → 批准 → 停止

准备专用飞书测试应用、测试群、仅安装在可丢弃测试仓库的 GitHub App，以及测试 Worker 的模型服务。按本地指南接通授权回调和 webhook。Worker 可运行在本机，本轮的飞书、GitHub、模型和人工审批均为真实服务或交互。

1. 群里要求关注 PR 评审，使用由他人创建的测试 PR，确保稍后批准投票的人不是 PR 作者。提交一条有实际内容的评审，然后重投同一签名事件。经过关注的投递时间窗，核对目标群只收到一次更新。
2. 另行请求对该 PR 当前提交发起需要本人批准的评审投票，验证另一位成员无法批准。由原请求者通过其个人审批路径批准具体提案，在 GitHub 查到目标提交上只有一票。
3. 等之前投票引起的通知处理完，在群里停止关注，再提交一条评审，等过投递时间窗，确认该关注没有再发通知。

### 验收评审与 CI 工作流

测试 Worker 已包含真实接入后，在该隔离环境执行 `stage "$LIVE" dispatch off` 开始演练。分别选用两份内置工作流，核对预览里的版本、仓库、目的地、工具与限额，由有权设置的人确认。

1. 评审场景在当前提交上提出反馈，核对指定群收到的摘要。
2. CI 场景让当前提交的一项检查失败，核对指定目的地收到一份报告，其中包含检查名和提交号。重投该事件后仍只有一份报告，PR 的头提交保持原值。首轮在聊天中创建的 CI 工作流只报告失败。后续宿主接入补丁准备接口 `preparedRepair` 后，才可向该工作流提供 `commit.signed`。
3. 停止两项工作流并再次触发事件。逐项记录脱敏的投递次数、批准证据和 GitHub 回读结果。[内置工作流](../../src/connectors/github/workflow-playbooks.ts) · [仓库 CI 配置](../ci-followup.zh-CN.md)

**生产开启调度的前提**是候选版本已包含第 4 步的聊天、已验证事件、唤醒与投递接入，两份工作流也已在测试环境实测通过。纯模拟通过或日志安静都不足以放量。禁止从有未提交改动的工作树部署、回退到错误的环境，或在演练中绕过审批。

从「设置」进入「GitHub」，可按仓库查看「能用什么」。已验证的渠道管理员还可查看「成员授权」。「我的授权」只列出当前持有人的记录。确认撤销前可查看受影响的定时任务和工作流。页面显示正在通知时，表示仍有工作尚未确认暂停。
