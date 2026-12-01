# 本地客户端：把本机的 coding agent 变成 worker

状态：草案，2026-11-30，待用户 review。之后按惯例开 RFC issue、交 Codex 评审。

## 0. 已经定下的事

都来自 2026-11-30 的讨论，括号里是用户的原话。

| | 决定 |
|---|---|
| 目的 | 把本机的 coding agent 接进来，变成 worker，并能编排它们；以后再加 computer use（“集成本地的 code agent，让他们变成 worker，同时能够编排他们。另外长期我可能会把 computer use 的功能加入进去”） |
| 和云上容器的关系 | 补充，不取代（“不是取代，是补充”） |
| 编排放在哪 | 云端和本地最终都支持，分优先级迭代（“以后可能都要支持……我们可以有优先级和逐步迭代”） |
| 技术栈 | 界面用 NSH，进程层用 herdr-core（“我希望是用 herdr-core + nsh”）；工具链用 Vite+ |

小实验（分支 `spike/nsh-viteplus`，笔记在 `docs/spikes/nsh-viteplus.zh-CN.md`）已经证明：同一份 NSH TSX 能在 macOS 原生窗口里运行，也能打包成网页，由 Worker 在 `/admin/` 下同源提供；Vite+ 能用一条命令跑完整个 workspace 的测试。Vite+ 在 Cloudflare 测试插件上的问题已经报给上游（voidzero-dev/vite-plus#3619），根因和绕过办法都已查明。

## 1. 要支持的场景

| 编号 | 场景 | 阶段 |
|---|---|---|
| S1 | 我在客户端里开几个 Claude Code、Codex 并行干活，每个在自己的 worktree 里；关掉窗口它们照常运行，再打开时接上 | P1 |
| S2 | 群里有人提出一件事，需要我电脑上的环境、私有仓库或内网；我说“用我的电脑做”，agent 派到我的电脑上，我确认后开始，结果回到群里 | P2 |
| S3 | 我在本地开的活，合上电脑前交给云上接着做，做完在飞书里通知我 | P2 之后（M3b） |
| S4 | 在客户端里看到云上任务的进度，并在这里处理审批 | P2 |
| S5 | 连不上云端时，客户端里的模型也能拆任务、分给本地 agent、汇总结果；重新连上后补交记录 | P3 |
| S6 | agent 操作本机的桌面应用（computer use） | P4 |
| S7 | 运营方、管理员和个人各自有一个后台页面 | 单独一条线 |

这些场景共同的主视角是**“需要我处理的事”**：在很多 agent 同时干活的时候，一眼看出哪件在等我、为什么等我，并且就地处理掉。界面围绕这一点来设计（见路线图 U1）。

## 2. 行业里的做法

| | T3 Code | Orca | herdr / herdr-core |
|---|---|---|---|
| 架构 | 本地 Node WebSocket 服务包住各家 agent，网页、桌面、手机三种客户端都连它 | Electron 主进程加单独的 process-host | 不画界面的常驻后台管理终端，界面另外做 |
| 接入 agent | 结构化：Claude Agent SDK、Codex app-server、ACP 等十来家 | 终端（node-pty），也引入了 Claude Agent SDK | 只管终端，从终端画面判断工作中、卡住还是空闲 |
| 关窗后 | 服务进程继续运行 | 由 process-host 管 | 核心卖点：继续运行，重启后能恢复 |
| 远程 | Tailscale、自建隧道 | 云端中继：电脑和手机都只向外连中继 | SSH |
| 界面 | Electron、React、React Native | Electron、React、React Native | GPUI（Zed）、长桥 gpui-kit |

从中取三点：

1. **进程层和界面分开**，关掉窗口工作不停。
2. **终端接入和结构化接入都要**：终端接入通用；结构化接入才能拿到消息、工具调用和审批，向云端汇报靠它。
3. **连接只由本机向外建立**，云端充当中继（Orca 的做法）。

## 3. 总体结构

```
┌──────────────── 本机 ────────────────────────────────────────────┐
│                                                                   │
│  NSH 客户端（只有界面，关掉不影响工作）                              │
│    │ hc connect（JSON-RPC，stdin/stdout）   │ 本机 socket          │
│    ▼                                        ▼                     │
│  herdr-core（hc）◀── 托管、保活 ──── aoa-runner（我们写的本机运行时）│
│    │ 终端：任何命令行 agent                   │ 管道：结构化 agent    │
│    ▼                                        ▼                     │
│  claude / codex / opencode …（终端模式）   codex app-server、       │
│                                            Claude Agent SDK、ACP   │
│                                             │                     │
└─────────────────────────────────────────────┼─────────────────────┘
                                              │ 向外的 WebSocket（P2）
                                              ▼
                              云端 Worker：local connector + local worker
                              （Brain、飞书、GitHub 不变）
```

三个部分，各管一件事：

| 部分 | 负责 | 不负责 |
|---|---|---|
| **herdr-core** | 终端：启动、保活、恢复、判断状态、接管；多台机器 | 结构化事件、和云端通信 |
| **aoa-runner** | 结构化 agent 会话、工作记录、worktree、审批队列、和云端的连接（P2）、本地编排（P3） | 画界面、终端模拟 |
| **NSH 客户端** | 所有界面 | 任何需要在关窗后继续的事 |

### 3.1 为什么还需要 aoa-runner

只用 herdr-core 加 NSH 不够，原因有三：

1. **NSH 启动的子进程会随应用一起退出**（应用退出时整个进程树被结束）。结构化 agent 和云端连接都必须在关窗后继续存在。
2. **herdr-core 只给终端**。结构化接入要的是干净的 stdin/stdout 管道和 JSON-RPC，经过 PTY 会有回显、换行转换等问题。
3. **P2 需要一个一直在线、向外连云端的东西**，P3 的本地编排也需要一个宿主。

aoa-runner 自己由 herdr-core 托管：作为一个保活的后台终端启动（`hc run --bg --keep --name aoa-runner …`），崩溃后由 herdr-core 拉起。

这样做有三个要在 M1 验证的坑：

1. **开机后谁来启动。** 电脑重启后，用户打开客户端之前，herdr-core 和 aoa-runner 都不会自己起来，云端派来的活会一直显示“设备离线”。要让 S2 真正“一直在线”，macOS 上还是需要一个轻量的 LaunchAgent，至少在登录时拉起 herdr-core（再由它拉起 aoa-runner）。
2. **aoa-runner 重启会断掉所有结构化 agent。** 终端模式的进程由 herdr-core 保活，但结构化 agent 是 aoa-runner 用管道启动的子进程，aoa-runner 一重启，管道就断了。升级时要先排空（等手上的工作做完再重启），并利用各家 agent 自己的会话恢复（Codex 的 thread resume、Claude 的 `--resume`）在重启后重新接上。
3. **只能有一个实例，也不能被误关。** 用锁文件加 socket 探活防止启动两份。客户端的工作列表里要把 aoa-runner 自己这个后台终端藏起来，免得用户点“停止”把运行时关掉。

### 3.2 herdr-core 用到哪些

接口是 JSON-RPC 2.0（协议第 1 代，`hc schema` 和 `rpc.discover` 给出完整描述），当前版本 0.1.22。

| 用途 | 接口 |
|---|---|
| 启动、结束、清理终端 | `terminal.run`、`terminal.kill`、`terminal.rm`、`terminal.keep` |
| 列表和状态 | `terminal.list`、`terminal.get`、`events.subscribe`（工作中、卡住、空闲、结束） |
| 显示和接管终端 | `terminal.attach`（原始流）、`terminal.read`、`terminal.send`、`terminal.keys` |
| 等 agent 做完一轮 | `terminal.wait` |
| 其他机器 | `machine.*`（以后用，P1 不做） |

**不依赖**它的模板、agent 互相派活这些功能：编排是我们自己的事（见 3.7），以免两套编排打架。

所有对 herdr-core 的调用都收在一个接口后面（`LocalRuntime`，见 4.2）。将来如果它不合适，可以换成自己的实现，界面和 runner 的其他部分不用改。

### 3.3 接入 agent 的两种方式

| | 终端模式 | 结构化模式 |
|---|---|---|
| 怎么跑 | 在 herdr-core 的终端里跑 agent 的命令行 | aoa-runner 用管道启动：Codex app-server（JSON-RPC）、Claude Agent SDK（stream-json）、ACP |
| 能接谁 | 任何命令行 agent | 有结构化接口的 agent |
| 得到什么 | 终端画面，以及 herdr-core 判断的状态 | 消息、工具调用、审批请求、改动、结束原因 |
| 谁来用 | 人坐在电脑前自己操作 | 被编排的工作：云端派来的（P2）、本地编排的（P3） |

**日常主要用哪种模式，M1 结束时要定下来。** 这决定 M2 的重心：

- 如果日常主要用终端模式，客户端的核心价值是“worktree 管理、按状态分组的多个终端、改动审查、关窗不掉”，结构化界面在 M2 只要够被编排的工作用就行。
- 如果日常主要用结构化模式，要做好准备：各家终端界面里的斜杠命令、快捷键、切换模型、粘贴图片等细节，在自己的界面里补齐的成本很高。

我的倾向是前者：人自己操作时用终端模式，被编排的工作用结构化模式，M2 不追求结构化界面和终端界面功能对等。

结构化模式下，各家的事件统一成一种格式（`AgentEvent`：消息、工具调用、审批请求、改动、完成或失败）。这和 T3 Code 的 provider-core 是同一个思路。每家一个适配器，先做 Codex 和 Claude，再做 ACP 的通用适配。

### 3.4 客户端界面

| 视图 | 内容 | 阶段 |
|---|---|---|
| 工作列表 | 所有会话，按状态分组（需要我、在做、做完），合并终端模式和结构化模式 | P1 |
| 终端 | NSH 的 Terminal 组件接 `terminal.attach` | P1 |
| 结构化会话 | 消息、工具调用、审批卡片 | P1 |
| 改动 | 每个 worktree 的 DiffView，可以丢弃、提交或开 PR | P1 |
| 云端 | 云上任务、审批、派到本机的活 | P2 |
| 管理 | 不在客户端里做：点 Soul 与记忆、连接、成员、用量、我的授权，**跳转到网页控制台对应的页面**（D40） | 随控制台 |

### 3.5 worktree

每件工作一个 git worktree，由 aoa-runner 创建和清理。默认放在仓库旁边的固定目录里，不放进仓库本身。工作结束后保留，直到人在界面上丢弃、合并或开 PR。主工作区一律不动（和我们自己的习惯一致：工作区里可能有用户没提交的改动）。

### 3.6 接入云端（P2）

按现有的 worker 契约（`docs/workers.md`、`src/workers/types.ts`）来，不另起一套。

**走 `Tasks` 那条路，不走 connector 工具那条路。** 现有代码里交出去的工作有两种生命周期，互不相通：

| | 由 connector 工具带着（豆包工作） | 由 Brain 启动（沙箱） |
|---|---|---|
| 模型给的参数 | 只有 `{ brief, continue_from }`（`run-tools.ts`） | worker 自己的 `options`（仓库等） |
| 运行中途的审批 | 没有 | `answer`、`decisionOn`、审批状态机 |
| 崩溃后核对 | 等待中的请求 | `standing`、`cancel` |
| 开始前等人 | 工具的等待 | `prepareStart` 返回 `waiting` |

本机的 agent 运行中会有大量审批，还需要“哪台设备、哪个仓库、哪家 agent”这些参数，所以走右边那条路：

- `prepareStart`：派活前核对设备绑定，并返回 `waiting`，等本人在私聊卡片上确认后才开始。
- `start`、`standing`、`cancel`、`answer`、`decisionOn`：转给 aoa-runner 执行。
- **要扩展契约的地方**：`start` 现在注明是给“以 agent 名义”的 worker 用的。本机 worker 是 `acts_as: "person"` 却走 `start` 这条路，这是第一次。RFC 里要写清：它怎样沿用“以本人名义”的那几条规矩（只有本人的 run 能看到和续做、撤销授权后中止、结果回到提出的地方）。

**新增一个 connector：`local`。** 它负责设备和本人的绑定、设备的长连接，以及给本机 worker 提供设备状态：

- 绑定设备用**浏览器授权这台电脑**（D41）：客户端打开浏览器，网页控制台里已登录的本人点“允许这台 Mac”，一次性授权经 `aoa://` 交回客户端，换成设备令牌。不需要运营方操作，也不在客户端里输密码。设备令牌可以在对话里撤销，也可以在网页“我的授权 · 设备”里撤销。
- 连接方向：aoa-runner 向外连到 Worker（这和飞书长连接相反：飞书那边是 Durable Object 主动连出去）。用 Cloudflare 的 WebSocket Hibernation，空闲在线的设备不占用活跃的 Durable Object。
- **一个人一个 Durable Object，管他名下的多台设备。** 每台设备上报自己有哪些仓库可用。模型在 `hand_over` 时看到的是“哪台设备在线、上面有哪些仓库”，由它来选。
- 设备离线、设备在线但仓库不在放行范围里，这两种情况分开告诉模型（D3）。
- aoa-runner 在本地保存一张带递增序号的待发事件表，断线重连后补报。“网络暂时断了但本地还在跑”和“设备彻底离线”要区分开。

**谁能把活派到我的电脑上（S2）。** 现有规则是：以本人名义的能力，只在这个人自己发的消息触发的 run 里可用，绝不在 A 说话的 run 里动用 B 的授权或资源。所以 P2 只做这一种：

- 群里 A 提出需求，**由我（B）自己说**“用我的电脑做”，才由我的 run 派到我的电脑上。这和现有模型完全兼容。
- “A 直接交办，系统自己发现需要 B 的电脑，去问 B”属于跨人派活，会打破现有的身份边界，还要决定多个人都绑了电脑时派给谁。这一点不在 P2 范围内，作为 D9 单独讨论。
- 给本人的确认卡片要明确写出“这是在某某群里提出的，结果会发回那个群，群里所有人都能看到”（和 `doubao.ts` 的授权卡片同一种写法），避免本机的私有代码或内网信息被误发到群里。

**在客户端里处理云上的审批（S4）也要经过 Brain。** 客户端不能绕过 Brain 直接调 `TaskSandbox.answer`，否则审批记录会缺失，飞书或 GitHub 上的卡片不会跟着改写，“群里已经有人拒绝就算拒绝”这类规则也会被绕过。客户端以本人的登录身份（B1）把决定交给 Brain，走同一套流程。

**上云的只有汇报。** 状态、结果文字、改动的统计、审批请求会上云；完整的对话记录和终端内容留在本机。

### 3.6.1 把本地的活交给云端接着做（S3）

这件事不比 S2 简单，单独做成一个里程碑（M3b，排在 M3 之后）。它有三个难点：

1. **工作区怎么交接。** 本地 worktree 里没提交的改动，推到一个临时分支（需要仓库的写权限），而不是打包上传整个目录，以免把本机的 `.env` 和密钥带上去。只交接 git 管理的内容。
2. **会话不能原样接续。** 本地跑的是 Claude Code 或 Codex，云上沙箱跑的是另一个 agent，会话格式不通。只能做成“交接摘要 + 分支”，在云上开一件新的工作，并用 `continue_from` 关联起来。
3. **客户端要能主动发起。** 客户端需要一个入口：以本人的身份，在本人和 agent 的私聊里发起一件云上的工作，而不只是被动接活。

M3 之前，这个场景的替代做法是：本人自己把分支推上去，在飞书里交代 agent 接着做。

### 3.7 本地编排（P3）

- **编排器放在 aoa-runner 里**，用和云端一样的一组工具（`hand_over`、`work_status`、`cancel_work`），只是 worker 换成本机的 agent。
- **规则只有一份，但只共享该共享的。** 适合抽成共享包（`packages/rules`）的是协议类型、工作和审批的状态机、额度计算、权限策略的判定。`src/brain/approval.ts` 里大部分逻辑是在处理聊天里的自然语言答复、消息编辑和撤回、多人答复时拒绝优先，本地单人点按钮用不上，不搬过去。
- **记录格式和云端一样。** 本地的工作记录用云端工作索引的格式和 ID，重新连上后直接补交。
- **模型从哪里来**：用本人自己的 API key，或者直接让某个本地 agent 担任编排者。到 P3 再定。

### 3.8 computer use（P4）

- 作为本机 worker 的另一种能力。
- Orca 已经有 macOS（Swift）、Linux、Windows 三个原生模块，可以参考。
- 安全要求比写代码高得多，到时单独设计。

### 3.9 后台页面（单独一条线；D38、D40 之后）

- 网页控制台用 React + Radix + Vite+（D38），只在浏览器里运行；客户端不内嵌，跳转过去（D40）。原因：Google 不允许在嵌入的 WebView 里登录（`disallowed_useragent`），浏览器还有密码管理和 passkey。客户端里保持原生的只有本机工作相关的视图和本机设置。
- 第一步是登录和角色，替换掉现在唯一的管理密钥（status 第 10 条）。
- 之后依次做运营方视图（只读）、个人视图（以我名义做过的事、我的授权、我的定时、撤销）、管理员视图。
- 页面只负责**查看和收回**，设置仍然在对话里完成。

## 4. 代码组织

### 4.1 仓库

本仓库改成 monorepo（小实验里已验证可行）：

```
src/ …                现在的 Worker，先不搬（以后再挪到 apps/cloud，单独一个 PR）
apps/client           NSH 客户端
apps/runner           aoa-runner
apps/console          网页控制台（React + Radix + Vite+，D38；由 Worker 提供）
packages/protocol     云端、runner、客户端之间的消息类型
packages/agent-events AgentEvent 以及 Codex、Claude、ACP 的适配器
packages/rules        审批、以本人名义、额度等判断（P3 之前抽出来）
```

工具链：`vp` 负责整个仓库的安装、检查、测试和任务编排（根包要加 `"vite": "catalog:"` 绕过 #3619）；`nsh` 负责客户端；网页控制台用 Vite+ 构建；`wrangler` 负责部署；aoa-runner 的打包方式见 D1。

### 4.2 本机运行时接口

客户端和以后的编排器都只调用这一个接口，不直接碰 herdr-core 或各家 agent：

```ts
interface LocalRuntime {
  sessions(since?: Cursor): AsyncIterable<SessionChange>;            // 列表和状态变化，可从某个位置补读
  /** id 由调用方给：云端交办时就是 work.id。同一个 id 再来一次，就是同一件工作，不会再起一份。 */
  start(id: WorkId, spec: SessionSpec): Promise<"started" | { refused: string }>;
  standing(id: WorkId): Promise<"there" | "none">;                    // 从没接过的，以后也不再接
  attach(id: WorkId): TerminalStream;                                 // 终端模式
  events(id: WorkId, since?: Cursor): AsyncIterable<AgentEvent>;      // 结构化模式；关窗再开时从游标续上
  pending(id: WorkId): Promise<Question[]>;                           // 现在挂着的审批和提问
  /** 和 Worker.answer 对齐：allow/deny，加上“本件工作内同类都允许”；按 question 的 id 幂等。多选问题用 choice。 */
  answer(id: WorkId, question: QuestionId, answer: { decision: "allow" | "deny"; standing?: boolean; reason?: string } | { choice: string }): Promise<void>;
  decisionOn(id: WorkId, question: QuestionId): Promise<QuestionFate>;
  send(id: WorkId, text: string): Promise<void>;
  stop(id: WorkId): Promise<"stopped" | "not_running">;
}

interface Worktrees {                                                 // 改动的查看和处理，单独一个接口
  changes(id: WorkId): Promise<WorktreeDiff>;
  discard(id: WorkId): Promise<void>;
  commit(id: WorkId, message: string): Promise<CommitId>;
  openPullRequest(id: WorkId, spec: PullRequestSpec): Promise<URL>;   // 推送本身也是对外动作，走审批
}
```

P2 里本机 worker 的 `start`、`standing`、`cancel`、`answer`、`decisionOn`，一一对应到这个接口。

## 5. 安全

- **本机接口只对本机开放。** aoa-runner 只监听本机的 socket（权限只给本人），客户端连接时要带上数据目录里的随机令牌。
- **连接只向外建立。** 本机不开放任何端口。设备令牌可以在对话里撤销，也可以在网页“我的授权 · 设备”里撤销。
- **云端派来的活默认要本人确认才开始**（见 D2），并且只能在本人放行过的仓库里做。
- **本机没有容器隔离，这是和云端沙箱最大的不同。** 只把起始目录设在 worktree 里挡不住任何东西：agent 跑一条命令就能读 `~/.ssh`、`~/.aws`，或者写别的目录。所以：
  - 云端派来的活**绝不默认全自动放行**；
  - 一律开启各家 agent 自带的受限模式（Codex 的 workspace-write 或 read-only 沙箱、Claude Code 的权限拦截模式）；
  - 访问 worktree 以外的路径、联网、执行敏感命令，一律进审批队列；
  - 这些默认值本人可以放宽，但只能针对自己在本地发起的工作，不能针对云端派来的。
  - D25 说的“能撤销的动作不再审批”只适用于云端沙盒和隔离的工作区。本机没有隔离，上面这几类动作在本机不算能撤销，照样进审批队列。
- **审批**：结构化模式下，agent 的审批请求进入审批队列，显示在客户端里；P2 里也可以发到飞书卡片上。终端模式是本人自己在操作，不另加拦截。
- **密钥和完整记录不离开本机。** 上云的内容见 3.6。

## 6. 路线图

每个里程碑按惯例走：RFC issue、设计文档、Codex 评审、分步 PR。**做完的标准是场景真的能用**，不是代码合并了。

| 里程碑 | 内容 | 完成的标准 | 依赖 |
|---|---|---|---|
| **M0 已完成** | NSH + Vite+ 小实验，上游 issue #3619 | 见小实验笔记 | — |
| **M1 P1 技术验证** | herdr-core + NSH + aoa-runner 的雏形：用 `hc connect` 列出、启动、接管 Claude Code；读出状态；aoa-runner 由 herdr-core 托管，用管道跑 Codex app-server，在界面上回答一次审批；worktree 加 DiffView；关掉客户端再打开能接上 | 在一个演示仓库里走通上面的每一步，并记录 NSH、herdr-core 不够用的地方。另外验证：登录后由 LaunchAgent 拉起 herdr-core 和 aoa-runner；aoa-runner 只能有一个实例；aoa-runner 重启后，结构化 agent 能用各家的会话恢复重新接上；Claude Agent SDK 在打包后能正常启动子进程。结束时定下日常主要用哪种模式（3.3） | — |
| **U1 UI 设计**（和 M1 并行） | 调研竞品的界面风格和核心页面；信息结构；关键流程（开一件工作、需要我处理的事、审查改动、交给云端、绑定设备）；状态的表达；和飞书卡片同一种语言的审批卡片；一套设计规范（`design/tokens.json`），生成 NSH 主题和网页 CSS 两份。交付可以点击的原型 | 你看过原型并定稿。视觉要明显超出竞品，要有让人眼前一亮的地方 | — |
| **M2 P1 可用版** | 本地手动模式做成你每天能用的客户端：工作列表、两种模式、worktree、改动处理、安装和升级 herdr-core | 你用它连续干一周的活，没有退回到命令行 | M1 |
| **B1 后台 v1**（并入云端控制台） | 登录（Google，D21）和角色，替换掉唯一的管理密钥；运营方视图 | 运营方用网页排查一次真实问题，不再用 curl | 小实验 |
| **B2 后台个人视图** | 以我名义做过的事、我的授权、设备和定时、撤销；在网页控制台，客户端跳转过去 | 一个普通用户能自己查看并撤销一项授权 | B1，#161 |
| **M3 P2 接入云端** | `local` connector 和本机 worker、在对话里绑定设备、汇报和审批转交、客户端里的云端视图 | 群里有人提出一件需要本机环境的活，你说“用我的电脑做”，确认后在你的电脑上完成，结果回到群里；在客户端里批准一次云上任务的审批，飞书上的卡片跟着改写 | M2、B1 |
| **M3b 交给云端接着做** | 推临时分支、生成交接摘要、在本人私聊里开一件云上的工作并关联起来 | 合上电脑前交出一件做到一半的活，云上接着做完，在飞书里通知你 | M3 |
| **M4 P3 本地编排** | runner 里的编排器、共享的规则包、离线记录补交 | 断开云端后让客户端拆一件事给两个 agent，并汇总结果；重新连上后云端能看到记录 | M3 |
| **M5 computer use** | 本机 worker 的新能力 | 另行设计 | M3 |

先后顺序：M1 和 U1 并行 → M2（和 B1 并行，两者都按 U1 的设计做）→ B2、M3 → M3b → M4 → M5。仓库迁到 Vite+ 是一个独立的 PR，在 M2 开始前做。

## 7. 决定

D13–D17 在 [local-client-ui](local-client-ui.zh-CN.md)，D26–D33 在 [hosted-agents](hosted-agents.zh-CN.md) §0。

### 7.1 已定

| 编号 | 问题 | 决定 |
|---|---|---|
| D5′ | herdr-core 是否内置（替代 D5） | **已定（用户，2026-11-30）：只内置。** app 自带锁定版本的 herdr-core（Apache-2.0，附 NOTICE）和 aoa-runner，永远用自带的，不连接外部已装的 herdr。首次设置里不再出现“安装 herdr-core”。代价：同时在用 herdr app 的人会有两套终端，接受。 |
| D10 | 群里交办、在本机做完的结果，发回群之前要不要先给本人看 | **已定（用户，2026-11-30）：直接发，可撤回。** 客户端里显示已发出的文字和群消息链接，并提供撤回。（Codex 建议默认先预览，用户选择直接发。） |
| D11 | “稍后”多久再提醒 | **已定（用户，2026-11-30）：每次都让本人选**（1 小时后 / 今天下班前 / 明早 / 指定时间）。首页“已推迟”里能找回；在别处处理了就取消提醒。 |
| D12 | 别人创建、把你拉进去的 bot，能不能把活派到你的电脑 | **已定（用户，2026-11-30）：默认关，逐个授权。** 你自己的 bot 默认允许；别人的 bot 要你逐个打开，可限定仓库；打开后仍需你本人在群里说“用我的电脑做”。一台电脑可绑定多个部署，各自可撤销。渠道按通用概念设计（飞书先做，钉钉、企微、Slack 以后接）。 |
| D18 | always-on agent 怎么托管、怎么新建 | **已定（用户，2026-11-30）：两种都支持，先做我们托管的多租户。** 普通用户在 app 里点“新建”就有一个 always-on agent（多租户共用部署、彼此隔离）；要自己掌控数据的团队继续自己部署（现在的方式）。多租户是一次架构改动，单独写设计文档和 RFC；飞书侧能否自动化先调研。新建页等这份设计定了再画。 |
| D19 | 多租户里 agent 和租户的关系 | **已定（用户，2026-11-30）：一个 agent = 一个租户。** 后端已按租户隔离（Brain 名带租户、Registry 按租户存应用、安装、身份、额度），这样改动最小；同一家公司要多个 agent 就建多个租户。 |
| D20 | 同一个 GitHub 仓库能不能给多个 agent | **已定（用户，2026-11-30）：可以。** 投递规则见 [hosted-agents](hosted-agents.zh-CN.md) §5.2：属于工作的事件给所属 agent；@ 机器人时有歧义就问，不猜；不请自来的事件由每个仓库一个主 agent 负责。 |
| D21 | 托管版平台账号怎么登录 | **已定（用户，2026-11-30）：Google 登录。** |
| D22 | 谁能注册 | **已定（用户）：邀请制。** 邀请绑定邮箱、一次性。不做按域名放行（见 hosted-agents §6）。 |
| D23 | 飞书怎么接入托管 agent | **已定（用户）：用户在开发者后台建「飞书智能体应用」（免审、有 Secret、长连接已配好），把 App ID 和 Secret 交给我们；缺的权限用到时再加。**见 [hosted-agents](hosted-agents.zh-CN.md) §3。 |
| D24 | 默认额度、收费 | **已定（用户）：我们先定默认值，运营后台可改；暂不收费，照常计量。** 见 hosted-agents §6.1。 |
| D25 | 审批：哪些动作要问人 | **已定（用户，2026-11-30）：两条都要。** ① 沙盒或工作区里能撤销的动作不再要求审批，审批只留给对外的动作（推送、在 GitHub 或群里以人的名义发言等）；② 审批卡片加“本件工作内同类都允许”。本机没有隔离，§5 的审批规则不变。 |

### 7.2 待定

| 编号 | 问题 | 我的建议 |
|---|---|---|
| D1 | aoa-runner 用什么写、怎么分发 | TypeScript（Claude Agent SDK 是 TS 的，和 Worker 共用包也最方便）。要不要打包成单个可执行文件，等 M1 实测 SDK 启动子进程的方式之后再定：这类 SDK 在 Bun 或 Node 的单文件打包下容易出问题。也不要在仓库里同时维护 Node 和 Bun 两套行为 |
| D2 | 派到本机的活，每件都要确认，还是可以事先放行某些范围 | 默认每件确认，这是本机没有容器隔离时的底线；以后再允许本人放行“某个仓库的只读工作”。和 #161 一起定 |
| D3 | 本机离线时，派给它的活怎么办 | 如实告诉模型，由模型决定是等还是改派给云上容器，代码里不写规则。“设备离线”和“设备在线但这个仓库没放行”分开说 |
| D4 | 个人后台是否就嵌在客户端里 | **已被 D40 取代**：不嵌入，跳转到网页。客户端自己请求云端接口（工作、审批、汇报）用设备令牌（D41），不依赖网页的 Cookie |
| D5 | herdr-core 的安装和升级 | 客户端检查它在不在、版本对不对（最低版本，并用 `rpc.discover` 检查需要的方法都在），缺了就带用户安装（herdr-app 的做法）；锁定接口的协议代数（已被 D5′ 取代，见上表） |
| D6 | 客户端放在本仓库，还是另开一个仓库 | 放在本仓库，因为协议和规则要共享；发布产物分开 |
| D7 | 先支持哪些系统 | 先只做 macOS；Windows、Linux 等 M2 稳定以后再做 |
| D8 | P3 的模型从哪里来 | 到 M4 再定 |
| D9 | 要不要支持跨人派活：A 在群里交办，系统自己判断需要 B 的电脑，去问 B | P2 不做，只支持 B 自己说“用我的电脑”。跨人派活会打破“以本人名义的能力只在本人的 run 里用”这条规则，还要决定多人都绑了电脑时派给谁，需要单独设计 |

## 8. 风险

| 风险 | 应对 |
|---|---|
| NSH（0.7）和 herdr-core（0.1）都很年轻，接口可能会变 | 锁定版本；中间隔一层 `LocalRuntime`；升级单独做 |
| herdr-core 的状态判断（工作中、卡住、空闲）是从终端画面推出来的，不一定准 | 结构化模式以 agent 自己的事件为准；终端模式只用来显示 |
| Codex app-server、Claude Agent SDK 的接口还在变 | 适配器各自独立，加版本检查 |
| 云端派活到个人电脑等于远程执行 | 连接只向外建立、默认本人确认、只能在放行过的仓库里做、设备可以随时撤销 |
| 两层编排（云端和本地）以后会重复 | 规则包和记录格式只有一份，P3 之前抽出来 |

## 9. 不做的事

- 不自己写终端模拟器，也不复刻 herdr 的终端界面功能。
- 不用 Electron。
- P1、P2 不做本地编排；P3 之前，连不上云端时只能手动用。
- 不把完整的对话记录和终端内容传上云。
- 不依赖 herdr-core 的模板和 agent 互相派活的功能。编排只有我们自己这一套。
