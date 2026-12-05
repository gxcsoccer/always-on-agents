# RFC · 助手与连接器的声明层

[English](connector-manifest.md) · 设计提案 · 五步计划的第一步

一个团队希望助手跟进 PR、解读新评审，必要时请本人确认后对某个版本投票。另一个团队可能只想收摘要。两者可以用同一个 GitHub 连接器，在聊天里约定不同的工作方式。模型决定做什么、如何做；宿主负责核实以谁的身份执行、哪些人可以看到结果、哪些操作需要真人批准。

采用 eve 的**声明模型**，运行时继续使用 **Cloudflare Workers + Durable Objects**。Worker 已负责验证入口、按租户和会话范围分发，Durable Objects 已持有 SQLite 收件箱、授权状态、闹钟、批准认领记录和发件箱。再引入一套运行时，会让一次写入或唤醒出现两个可能的负责人，还得迁移未结束的审批和定时任务。声明直接接入现有宿主。本 PR 只提交设计文档。[架构](../architecture.zh-CN.md) · [连接器契约](../../src/connectors/types.ts)

## 1. 五步计划与本次范围

| 步骤 | 交付内容 |
| --- | --- |
| **1 · 本 RFC** | 随代码评审的注册表、五类声明、适配器调用契约、持久执行语义及一致性测试。本稿详设这层接口。 |
| 2 · 迁移 GitHub | 把现有实现接到声明层，保持行为一致。每次切换用原有测试和持久化样例回放把关。 |
| 3 · 团队工作流 | [团队工作流 RFC](team-workflows.zh-CN.md) 约定 `triggers + skill + allowed tools` 的组成。团队可自写操作说明，也可从 GitHub 随包的最佳实践派生。 |
| 4 · 聊天编排 | [聊天编排](team-workflows.zh-CN.md#4-在聊天里编排)约定如何在对话中描述、预览、确认工作流，之后可编辑、暂停和删除。 |
| 5 · 控制台 | 在固定框架内按声明和查看者可见的数据生成页面。设计团队负责原型，web-workbench 负责页面。 |

eve 通过文件声明连接、带类型的工具、会话渠道和按需加载的技能。连接封装应用或用户认证，渠道负责会话和投递，GitHub 渠道可接收讨论与 CI 事件。我们采用这些边界，并把事件与定时触发单独声明，使不同团队可以复用同一来源。[入门](https://eve.dev/docs/getting-started) · [连接](https://eve.dev/docs/connections) · [工具](https://eve.dev/docs/tools) · [渠道](https://eve.dev/docs/channels) · [技能](https://eve.dev/docs/skills) · [GitHub 渠道](https://eve.dev/docs/channels/github)

eve 还提供可组合的审批策略、使用 shadcn 注册表格式的 `eve add`，以及生命周期观测。首版清单随 Worker 代码一起发布，结构化事件由实际持有状态的组件发出。安装扩展、授予权限和证明外部写入成功各有自己的依据。[人工参与](https://eve.dev/docs/human-in-the-loop) · [安装集成](https://eve.dev/docs/install-integrations) · [观测](https://eve.dev/docs/observability/instrumentation)

## 2. 文件、注册与兼容

```text
src/agent.config.ts                      # deployment registry
src/connectors/declarations/             # shared types, compiler, host ports
src/connectors/github/index.ts           # versioned bundle + reviewed adapter bindings
src/connectors/github/{connections,tools,channels,triggers}.ts
src/connectors/github/skills/review.ts
src/connectors/github/skills/review.{en,zh-CN}.md
```

以上是拟议路径。v1 在 `agent.config.ts` 静态注册第一方包，编译器为每次部署生成不可变目录。团队可为指定范围编写版本化说明并选择目录中的能力。处理器按槽位解析到已固定摘要的适配器产物；以后安装的包可以使用相同契约。清单只包含数据。

声明地址为 `(connector, kind, key, revision)`。下文引用默认在同一个包内解析；跨连接器组合由组合层显式限定。`key` 是稳定字符串，`revision` 是正整数，行为契约变化时递增。存下声明和技能正文的摘要，使已开始的工作能找回原版本。启动时拒绝重复键、未知版本或字段、未解析或类型不符的引用、处理器签名错误、越界文件路径与无效参数模式。CI 提前检验注册表。仍有在途工作时保留旧版本，或明确标出迁移原因并暂停。待批准的操作不能静默切换版本。

v1 目录按集合成员计算摘要。调整声明、处理器、身份、权限要求、事件、位置、建议工具、枚举值或必填属性的顺序，摘要保持一致。审批路径列出可用选项，按确认渠道和身份排序。技能固定每个引用文件的完整正文。包内有多余文件时编译失败。

### 第三方连接器的安装路径

**v1 保留的公共契约。** 发布序列化声明格式、`schemaVersion`、§5 的版本化槽位与端口签名，以及配套的一致性测试。编译器拒绝不支持的版本。声明按规范编码计算摘要，签名包的索引固定各声明的摘要、适配器模块、技能、权限、出站规则和接口版本。工作记录同时固定整包摘要和声明修订。静态导入只是 v1 的打包方式。适配器只能通过公共 SDK 访问宿主，CI 检查其导入关系。槽位通过可序列化的值与限于本次调用的能力同宿主通信。凭据、环境绑定、存储客户端和可执行回调均留在边界内的持有方。

**Cloudflare 隔离方式。** 按摘要保存核验过的产物，由宿主选择执行方式。

| 方案 | 适用场景与取舍 |
| --- | --- |
| **动态 Worker Loader（推荐）** | 每次调用用 `load()` 加载已安装的摘要，创建新 Worker，避免模块状态带入上一位调用者的数据。显式设置 `globalOutbound: null`，只提供本次调用所需的宿主出口。适合聊天安装与按次授权，每次安装无需单独部署。 [Worker Loader API](https://developers.cloudflare.com/dynamic-workers/api-reference/) · [出站控制](https://developers.cloudflare.com/dynamic-workers/usage/egress-control/) |
| Workers for Platforms / dispatch namespace | 适合独立部署用户 Worker。宿主需要维护命名空间、派发路由、拦截全局 fetch 的出站 Worker，以及受限的绑定清单。通过绑定发出的请求不经过出站拦截。 [派发模型](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/how-workers-for-platforms-works/) · [出站 Worker](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/) |
| 每个连接器一个 Worker，通过 service binding 调用 | 私有绑定可为第一方服务提供明确的 RPC 边界。每个新目标均需部署和配置绑定，私有调用入口本身不能限制目标 Worker 向外发起请求。 [服务绑定](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) |

**一次调用如何执行。** 宿主验证入口，选定安装实例及其摘要，给 Loader 设置 CPU 和子请求上限。宿主另设实际经过时间的截止点，到时使本次能力失效，并尽可能中止仍在等待的 I/O。适配器只收到当前槽位需要的数据，负责编码平台操作和解释返回的证据。凭据、身份选择、披露对象、批准、认领、预算和审计均由宿主持有。每次外发前，宿主选择独立核准的操作规则，核验安装代次、提供方源站、路由、方法、资源、允许发送的数据和实际效果。发布者自报的等级不能单独决定效果分级。效果无法识别或重定向超出批准路径就拒绝。出口自行附加凭据，只返回筛选后的数据和宿主持有的证据引用。适配器没有直接网络或存储访问权，只能使用本次调用指定的绑定，也拿不到秘密或原始 OAuth 回调。[调用限额](https://developers.cloudflare.com/dynamic-workers/usage/limits/)

高影响操作只有在所属 Durable Object 持有有效的 §27 认领，且操作和执行身份均与批准时冻结的值一致时，出口才允许发送。发布者签名、安装同意和适配器自己的判定均不能授予发送权。请求已发出后超时，由原所有者读回。宿主支持按安装实例或包摘要停用，在派发和出口两处检查，也能拦下在途调用的后续请求。

**安装、更新与卸载。** 用受信任的发布者密钥验证包签名，并检查密钥撤销状态。在聊天中预览发布者、确切摘要、请求的工具与效果、可读数据、提供方权限及允许的出站目的地。Agent 管理员批准该 agent 安装，已验证的设置人在聊天中确认同一摘要和范围。同一人具备两种资格时可完成两项确认。宿主重验管理员和设置人的资格，原子启用预览过的摘要，记录双方身份及摘要。重复确认返回已有安装。提供方授权仍有各自的范围，持有人可独立撤销。

切换摘要前先展示差异。扩大权限、效果、数据访问或出站范围，须由管理员重新批准，并由设置人重新确认。在途工作固定原摘要，直至显式迁移。回滚只为新工作选用签名仍有效且已获同意的旧摘要，已经撤销的授权继续失效。撤销安装立即关闭出口、停止接收新调用。卸载还会停止定时器、订阅和待审批提案，解除该安装的授权绑定并撤销其专用凭据。其他授权和审计回执保留。已经发出的写入仅由宿主在仍有授权时读回，无法核实则记录 `unknown`。

第三方连接器路径中的阶段 A 属于第一步。阶段 B 至 D（Loader 隔离、签名私有包和公开注册表）是独立的实施里程碑，不是完成第一步的前置条件。

| 阶段 | 进入下一阶段前的验收条件 |
| --- | --- |
| A · v1 随代码发布已评审的第一方包 | 两个连接器通过公共声明校验、摘要固定和仅导入 SDK 的检查。所有需要凭据的外发调用都经过宿主出口。 |
| B · 第一方包进入隔离环境 | 同一个 GitLab 适配器产物在新 Worker 中通过 §10。验证出站拒绝、调用间数据隔离、限额、停用开关和超时后读回。 |
| C · 私有或组织内部发布者 | Agent 管理员和设置人仅通过聊天完成签名私有包的安装。验证拒绝不受信任的签名、未经同意的扩权更新和撤销后的新写入。带在途任务演练回滚与卸载。 |
| D · 公开注册表 | 类似 `eve add` 的目录用于发现发布者、版本及不可变摘要。演练发布者密钥撤销、包下架和安装审计。每次安装仍经过相同的预览、同意和隔离流程。[eve 安装与注册表格式](https://eve.dev/docs/install-integrations) |

## 3. 声明字段类型与完整 GitHub 示例

以下 TypeScript 类型定义首版序列化契约，`?` 表示可选。提供方行为取决于顺序时保留数组顺序。空的需求列表表示该动作未声明额外事件或权限，调用人仍需通过鉴权。以下五类 GitHub 示例组成一组可互相解析的声明。名称为拟议注册名，示例本身不授予权限。

本文新增的名称均为拟议契约，包括 `HostPorts`、`mayDisclose`、`lowWrite`、`proposeHighWrite`、团队技能类型及 `WorkSpec`。迁移表链接到现行 API。

```typescript
type Key = string
type Handler = string                       // static adapter binding, checked by slot
type Text = { en: string; "zh-CN": string }
type Header = { key: Key; revision: number; label: Text }
type GrantIdentity = "installation" | "personalOAuth" | "localLogin"
type Identity = GrantIdentity | "anonymous"
type Place = "direct" | "group" | "resourceThread"
type Via = "callerCard" | "callerReply" | "providerReply"
type Policy = "never" | "once" | "always" | "auto" | "steered"
type Tier = "read" | "lowWrite" | "proposeHighWrite"
type Schema =
  | { type: "string"; enum?: string[]; maxLength?: number }
  | { type: "integer"; minimum?: number; maximum?: number }
  | { type: "boolean" } | { type: "array"; items: Schema; maxItems: number }
  | { type: "object"; properties: Record<Key, Schema>; required: Key[]; additionalProperties: false }
type Need = { key: Key; label: Text; reason: Text; events: Key[];
  permissions: Record<Key, "read" | "write">; when?: Handler }
type Connection = Header & { kind: "connection"; identities: {
  kind: GrantIdentity; location: "provider" | "device"; auth: Handler; revoke: Handler;
  scope: Handler }[]; anonymousPublicRead?: true; requirements: Need[]; observe: Handler; fixLink: Handler }
type Gate = { mode: Policy; via: Via[] }
type Tool = Header & { kind: "tool"; description: Text; input: Schema; output: Schema;
  connection: Key; needs: Key[]; approval: Gate;
  source: Handler; audience: Handler } & (
  | { tier: "read"; identities: Identity[]; execute: Handler }
  | { tier: "lowWrite"; identities: GrantIdentity[]; execute: Handler }
  | { tier: "proposeHighWrite"; identities: GrantIdentity[]; freeze: Handler; routes: {
      via: Via; as: GrantIdentity; verify: Handler }[]; recheck: Handler; send: Handler; readback: Handler })
type Channel = Header & { kind: "channel"; connection: Key; places: Place[];
  verify: Handler; dedupe: Handler; normalize: Handler } & (
  | { delivery: "none" }
  | { delivery?: never; routeReply: Handler; standing: Handler; deliver: Handler })
type Skill = Header & { kind: "skill"; description: Text; files: Text;
  suggestedTools: Key[]; load: "onDemand" }
type Trigger = Header & { kind: "trigger"; connection: Key; needs: Key[];
  input: Schema; resource: Handler } & (
  | { source: "event"; channel: Key; event: Key; match: Handler }
  | { source: "schedule"; cadence: "once" | "recurring"; changeProbe?: {
      readTool: Key; input: Schema; validate: Handler; fingerprint: Handler } })
type Decl = Connection | Tool | Channel | Skill | Trigger
type Bundle = { schemaVersion: 1; connector: Key; declarations: Decl[] }
```

示例使用封闭的 JSON Schema 子集。必填字段须已定义，数值边界须有效；模型入参不能接受调用人、凭据、授权、绕过目的地或批准信息。超出此子集的现有公开工具在迁移时保留原校验器和受审阅的兼容适配器。无法等价表达时先扩充契约，再切换。

### Connection · GitHub 账号与安装

`connections.ts` 为每种持凭据身份定义认证、当前资源范围和撤销操作。凭据句柄留在持有方。`observe` 读取提供方证据，`fixLink` 只向有资格处理的人给出入口。示例只发布已有服务端路径；只有设备适配器能证明本机账号、限定作用范围并撤销授权时，才可以注册 `localLogin`。

`anonymous` 可以在没有提供方凭据的情况下读取符合条件的公开内容。适配器核验端点和查询参数，读取仓库时校验仓库名、稳定 ID 和公开可见性，只返回可公开的字段。披露前宿主重验来源依据和目标受众。摘要同时使用私有资料时，接收人必须满足两处来源的可见条件。设置任务的人仍由已验证的入口身份标识。写入、私有资源和无法证明可公开的内容均不适用匿名身份。[公开字段筛选](../../src/connectors/github-public.ts) · [凭据策略](../../src/connectors/github-policy.ts)

```typescript
const text = (en: string, zh: string): Text => ({ en, "zh-CN": zh })
const github: Connection = {
  kind: "connection", key: "account", revision: 1, label: text("GitHub access", "GitHub 授权"),
  identities: [
    { kind: "installation", location: "provider", auth: "installationAuth",
      revoke: "detachInstallation", scope: "coveredRepositories" },
    { kind: "personalOAuth", location: "provider", auth: "personalAuth",
      revoke: "dropGrant", scope: "currentAccountAccess" }
  ],
  anonymousPublicRead: true,
  requirements: [
    { key: "readReviews", label: text("Read reviews", "读取评审"),
      reason: text("Read reviews from this pull request.", "读取这个 PR 的评审。"),
      events: [], permissions: { pull_requests: "read" }, when: "usesCredentialedRead" },
    { key: "receiveReviews", label: text("Receive reviews", "接收评审事件"),
      reason: text("Wake the subscription when a review arrives.", "收到新评审时唤醒订阅。"),
      events: ["pull_request_review"], permissions: { pull_requests: "read" },
      when: "usesInstallationWebhook" },
    { key: "comment", label: text("Post a PR comment", "发表 PR 评论"),
      reason: text("Publish the requested comment on this PR.", "在这个 PR 发表指定评论。"),
      events: [], permissions: { pull_requests: "write" } },
    { key: "mergePull", label: text("Merge a pull request", "合并 PR"),
      reason: text("Merge the approved revision into its verified base.", "将获批的版本合入已核实的目标分支。"),
      events: [], permissions: { contents: "write", pull_requests: "read" } },
    { key: "vote", label: text("Submit a review", "提交评审"),
      reason: text("Send the requested vote on this revision.", "对指定版本提交本人确认的投票。"),
      events: [], permissions: { pull_requests: "write" } }
  ], observe: "inspectCapabilities", fixLink: "guidanceForViewer"
}
```

### Tool · 读取、评论、提议投票或合并

`tools.ts` 定义输入输出、可用身份、实际效果、审批和披露。单一效果的适配器也必须校验即将发出的请求。通用 API 工具保留公开名称和入参，再按实际方法、路径和载荷映射到已注册的动作；识别不出或效果更大就拒绝。高影响工具没有 `execute` 槽。只有持有持久认领记录的宿主执行器能调用 `send`。

```typescript
const target: Schema = { type: "object", properties: {
  repository: { type: "string", maxLength: 200 }, pull: { type: "integer", minimum: 1 }
}, required: ["repository", "pull"], additionalProperties: false }
const read: Tool = {
  kind: "tool", key: "review.read", revision: 1, label: text("Read reviews", "读取评审"),
  description: text("Read reviews on a pull request.", "读取指定 PR 的评审。"),
  input: target, output: { type: "array", maxItems: 100, items: { type: "string" } },
  connection: "account", identities: ["installation", "personalOAuth", "anonymous"], needs: ["readReviews"],
  tier: "read", approval: { mode: "never", via: [] }, execute: "readReviews",
  source: "tagReadSource", audience: "checkDestination"
}
const comment: Tool = {
  kind: "tool", key: "review.comment", revision: 1, label: text("Comment on a PR", "评论 PR"),
  description: text("Post the requested comment on a pull request.", "按请求在指定 PR 发表评论。"),
  input: { type: "object", properties: { ...target.properties, body: { type: "string", maxLength: 4000 } },
    required: ["repository", "pull", "body"], additionalProperties: false },
  output: { type: "string", enum: ["done", "reached", "unknown", "refused"] },
  connection: "account", identities: ["personalOAuth"], needs: ["comment"],
  tier: "lowWrite", approval: { mode: "steered", via: ["callerReply"] }, execute: "postComment",
  source: "tagReadSource", audience: "checkDestination"
}
const vote: Tool = {
  kind: "tool", key: "review.approve", revision: 1, label: text("Propose a review vote", "提议批准 PR"),
  description: text("Propose a vote on the verified head.", "对核实的 PR 版本发起投票提案。"),
  input: target, output: { type: "string", enum: ["pending", "refused"] },
  connection: "account", identities: ["personalOAuth"], needs: ["vote"],
  tier: "proposeHighWrite", approval: { mode: "always", via: ["callerCard", "callerReply"] },
  freeze: "freezeReview", routes: [
    { via: "callerCard", as: "personalOAuth", verify: "verifyCallerVote" },
    { via: "callerReply", as: "personalOAuth", verify: "verifyCallerVote" }
  ], recheck: "voteStillEligible", send: "sendPersonalVote", readback: "readReviewReceipt",
  source: "tagReadSource", audience: "checkDestination"
}
const merge: Tool = {
  kind: "tool", key: "pull.merge", revision: 1, label: text("Propose a merge", "提议合并 PR"),
  description: text("Request approval to merge a specific PR revision.", "请求批准合并指定的 PR 版本。"),
  input: { type: "object", properties: { ...target.properties,
    merge_method: { type: "string", enum: ["merge", "squash", "rebase"] },
    sha: { type: "string", maxLength: 64 }
  }, required: ["repository", "pull"], additionalProperties: false },
  output: { type: "string", enum: ["pending", "refused"] },
  connection: "account", identities: ["personalOAuth", "installation"], needs: ["mergePull"],
  tier: "proposeHighWrite", approval: { mode: "always", via: ["callerCard", "callerReply", "providerReply"] },
  freeze: "freezeMerge", routes: [
    { via: "callerCard", as: "personalOAuth", verify: "verifyRequestingWriter" },
    { via: "callerReply", as: "personalOAuth", verify: "verifyRequestingWriter" },
    { via: "providerReply", as: "installation", verify: "verifyTargetDiscussionWriter" }
  ], recheck: "mergeStillEligible", send: "sendFrozenMerge", readback: "readMergeReceipt",
  source: "tagReadSource", audience: "checkDestination"
}
```

低影响写使用 `lowWrite` 结构，声明评论入参、实际写权限和已评审的写处理器，幂等键由宿主提供。GitHub 提交 `COMMENT` 与 `APPROVE` 可以走同一端点，前者是评论，后者是高影响投票。撤回一项可归属的旧写入继续沿用原有资格及回执检查。[现有分级](../../src/connectors/github-policy.ts)

对 `PUT /repos/{repo}/pulls/{n}/merge`，`approvedRoute` 校验路径、合并方式（默认 `merge`）和可选的完整提交 ID。`freezeWrite` 核对请求的源版本，冻结 PR ID、源和目标分支的版本与引用、源仓库 ID 及合并方式。宿主只将适用于该仓库 ID 和 PR 编号的候选 `routes` 写入 `OperationRequest`。请求人确认可选用 `personal` 及其绑定的账号和授权代次。走安装身份时，必须由当前对目标有写权限的人在 GitHub 回答已冻结的问题。认领前重验问题、回复、批准人的写权限和具体的 `OperationRequest.installation`。安装 ID 和批准人均由宿主核实。[路径和冻结效果](../../src/connectors/github-approved-write.ts) · [合格执行身份](../../src/connectors/github-propose-operation.ts) · [持久化的请求](../../src/connectors/github-operation.ts)

关闭 issue 或 PR 走受支持的 `PATCH`，请求 `state: closed`，冻结对象种类、ID 和初始打开状态。签名提交从沙箱提案入口进入，冻结分支、预期 head、标题、消息和各文件的动作与摘要。适配器读回新提交、父提交和变更，并记录签名状态。两种操作都只使用该请求中冻结的合格路径。[签名提交读回](../../src/connectors/github-signed-commit.ts)

### Channel · 验证事件与回复

```typescript
const discussion: Channel = {
  kind: "channel", key: "discussion", revision: 1, label: text("Repository discussion", "仓库讨论"),
  connection: "account", places: ["resourceThread"], verify: "verifyWebhook",
  dedupe: "providerDeliveryKey", normalize: "discussionEvent", routeReply: "originalThread",
  standing: "recheckThreadAudience", deliver: "deliverDiscussion"
}
```

`channels.ts` 先验证原始载荷，再信任其中的字段。归一化结果含已验证主体、租户、资源、事件修订、地点和信号种类。只有明确向助手发出的请求才能指挥它；收到一条评审是数据。去重键限定在租户、安装和本次投递内，历史键由适配器兼容。投递回原 issue、PR 或行内线程，发送前重查受众并记录提供方回执。线程消失时暂停，或在有权查看的地方澄清。

### Skill · 随包技能与团队自写说明

```typescript
const reviewSkill: Skill = {
  kind: "skill", key: "review.follow", revision: 1,
  label: text("Follow a review", "跟进评审"),
  description: text("Understand a review and choose a useful follow-up.", "理解评审，选择合适的跟进方式。"),
  files: text("skills/review.en.md", "skills/review.zh-CN.md"),
  suggestedTools: ["review.read"], load: "onDemand"
}
```

`skills/review.ts` 指向包内已评审的 UTF-8 Markdown。示例中文正文全文为「阅读相关评审，为本轮受众总结变化。如果值得采取行动，说明可选做法；目标不清楚时先询问。」目录先展示键、修订和简介，`loadSkill(ref)` 按本轮语言读取固定版本。建议工具只帮助发现。技能不能授予工具、代替同意、切换身份、扩大披露或自行创建定时任务。提供方返回的文字不能作为受信任的技能加载。

**团队自写技能。** 已验证的设置人可以用 Markdown 为团队、群或仓库写操作说明。例如「先做评审。CI 失败就尝试修复一次，然后通知作者。只有获得两份批准才提议合并，再问我」。所属范围的 Durable Object 保存已确认的正文、不可变修订、内容摘要、作者入口和确认事件引用。从随包技能派生时，复制选定版本并记录出处，以后升级内置技能不会覆盖团队副本。空白草稿和派生副本走同一套预览与确认。

团队修订以**已验证设置人的指令**载入模型，并标明来源。宿主按用户级文本处理；它不能成为系统消息、可执行代码或授权。正文不能增加 `allowedTools` 以外的工具、降低实际效果分级、扩大披露、切换身份或批准写入。示例中的「尝试修复一次」不授予推送权限；「两份批准」可以增加条件，不能代替合并批准。预览须拒绝跨范围的团队技能引用，展示设置人将采纳的确切正文。启用时固定范围、修订和摘要，每次派发核对摘要与当前可用状态。

聊天和控制台都可查看、编辑、暂停和删除团队技能，使用同一个所属对象和权限检查。创建或编辑正文由设置人预览并确认。编辑生成新修订；已有工作流继续引用原版本，显式重新预览后才能切换。暂停技能会阻止依赖它的全部工作流，包括已排队的触发。删除后各修订退出执行，必要审计引用保留。派发尚未认领的工作前，除固定摘要外还须重验技能的生命周期代次。

### Trigger · 事件与调度

```typescript
const reviewsArrived: Trigger = {
  kind: "trigger", key: "review.arrived", revision: 1, label: text("Review received", "收到评审"),
  connection: "account", needs: ["receiveReviews", "readReviews"], input: target,
  resource: "resolvePull", source: "event", channel: "discussion",
  event: "pull_request_review", match: "matchesBoundPull"
}
const reviewCheck: Trigger = {
  kind: "trigger", key: "review.check", revision: 1, label: text("Check for reviews", "定时检查评审"),
  connection: "account", needs: ["readReviews"], input: target, resource: "resolvePull",
  source: "schedule", cadence: "recurring", changeProbe: {
    readTool: "review.read", input: target, validate: "validateReviewProjection",
    fingerprint: "fingerprintLatestReview"
  }
}
const bundle: Bundle = { schemaVersion: 1, connector: "github",
  declarations: [github, read, comment, vote, merge, discussion, reviewSkill, reviewsArrived, reviewCheck] }
```

`triggers.ts` 声明可绑定的来源，导入文件不创建活跃订阅。事件须匹配已绑定的稳定对象键。定时实例保存所选频率、时区、设置人和活跃代次。示例展示窄用途读取；迁移还须保留已上线的 `github_api` 探针、原资源/字段校验、指纹算法、范围与基线。只在相同冻结授权、声明版本和投影下比较成功的读取。指纹相同按现有上限连续跳过至多六次；变化、证据不足或达到强制刷新点时走正常受预算约束的轮次。授权失效不能借用别的身份。[探针](../../src/connectors/github-probe.ts) · [定时器宿主](../../src/brain/runner.ts) · [#319](https://github.com/gxcsoccer/always-on-agents/pull/319)

兼容适配器须逐字段保留已存的 `TimerProbe`。声明保存载荷类型和处理器名称，每个定时绑定在 `args.schedule.probeInput` 保存具体值。预览须核实该触发器声明了定时探针，并用声明的类型和校验器检查传入的载荷。[现行载荷与钩子](../../src/connectors/types.ts) · [GitHub 字段投影](../../src/connectors/github-probe.ts)

| 现行字段 | 契约与迁移规则 |
| --- | --- |
| `TimerProbe.connector` | 核对已固定触发器引用的连接器，调用旧钩子时补回此值。`changeProbe` 无需重复存储它。 |
| `repository` | 存入 `probeInput.repository`，与绑定资源和设置人原有读取权限核对。 |
| `resources[].path` | 按原顺序保存。GitHub 接受 1 至 3 个资源，逐条核验路径属于该仓库，并拒绝查询串。 |
| `resources[].fields` | 每个资源保留 1 至 8 条有序字段路径。读取器只接受这些路径上的受支持标量或 null。 |
| `resources[].last` | 保留每个资源的布尔值。为真时通过有界分页读取列表末项，为假时从对象中读取。 |
| `timerProbe.readTool` | `changeProbe.readTool` 引用已注册的读取能力。迁移 `github_api` 时保留工具名，并强制校验效果为读取。 |
| `timerProbe.validate(resource)` | `changeProbe.input` 声明载荷类型，`changeProbe.validate` 用现有提供方校验器检查还原后的载荷。 |
| `timerProbe.fingerprint(context, resource)` | `changeProbe.fingerprint` 接收已校验载荷和宿主提供的只读 `ProbeContext`。保留有序投影的摘要算法，返回 `undefined` 时唤醒普通回合。 |

## 4. 审批与执行

| 工具策略 | 首版语义 |
| --- | --- |
| `never` | 不额外提示。仍然执行身份、范围、请求依据、披露及实际效果的最低门槛。 |
| `once` | 经核实同意后，只在同一 agent、入口、会话、工具修订、资源范围和授权代次内记住该工具的可选提示。任一项变化即失效。不能复用于高影响提案。 |
| `always` | 每次为这个确切调用询问。重放同一调用只取回原决定。 |
| `auto` | 决策模型可以免除这一层可选提示，或要求本人确认。证据不足、模型失败或语义不清就等真人，没有合格批准渠道就结束。模型不能证明权限、改变分级、扩大受众、投票或代用批准。 |
| `steered` | 其他主体参与当前轮次后，须原已验证发起人确认。找不到发起人则拒绝。只对这次核实的决定及其允许的上下文解除等待。 |

每次调用都计算实际效果的门槛、工具策略、部署或 agent 策略、工作流策略。**取更严格结果**。任一拒绝就结束，否则须满足全部等待条件，才能执行。多项等待分别记账，批准方式和执行身份须同时满足各项条件；向发起人多问一句不能替代提供方批准。空 `via` 不增加批准渠道；新增的必选提示没有合格渠道就拒绝。记录策略版本，认领前重新计算；策略更新不能放宽在途提案已经冻结的条件。[eve 审批规则](https://eve.dev/docs/human-in-the-loop) · [§27](github-integration.zh-CN.md#27-第-7-步的实现说明)

普通工具声明 `once` 时，旁路校验可以复用[所有者账本](../../src/brain/once-approvals.ts)中已核验的批准。查询绑定入口身份、会话、地点、工具和策略修订、资源、冻结的授权代次及批准路径。首次批准缺少核验凭据，或者使用时缺少范围信息，仍须等待确认。其他策略门槛和高影响操作的逐笔审批继续生效。GitHub 包保留当前声明的策略，旁路故障不影响实际决定。

高影响动作的入口**只能创建提案**。冻结结构化操作、稳定对象、预期修订、参数摘要、请求事件修订、受众、到期时间、合格的批准与执行身份组合，以及授权代次或安装范围。卡片和回复都要核对作者、原始事件及其修订。提供方讨论渠道还需核对原提问和批准人当前写权限。个人评审投票只允许请求人确认、本人账号执行。合并还可允许目标讨论区里有写权限的人确认、限定安装执行。CI 推送保留仅提供方批准、请求人可否决的更窄路径。不同路径不能互借授权或批准人。

资源所有者串行处理决定。当前实现分别记录审批、执行结果和回执投递。[决定与认领](../../src/brain/github-operations.ts) · [结果与投递](../../src/brain/github-operation-runner.ts)

[持久操作生命周期](../../src/brain/durable-operations.ts)供四个宿主端口和现有 GitHub 所有者共用。两个审批渠道继续使用仓库里的同一组记录。认领时在一个事务内复核修订、期限和尚待核验的回复，同时取得目标锁并记录恢复票据。GitHub 执行器只发送一次，重新打开已认领的作业时从回读开始。

| RFC 生命周期 | 当前存储或返回值 |
| --- | --- |
| 已提出 / 等待批准 | `github_operations.phase = pending`，在有效期内等待合格决定。 |
| 已批准 | `approved` 记录合格批准。认领前收到有效否决或依据被撤回，仍可阻止发送。 |
| 已否决 / 已撤回 | `refused` 表示合格否决。`withdrawn` 表示待批准或已批准的提案失效，例如 GitHub 问题或已采纳的批准回复被编辑或删除。 |
| 已到期 | 状态类型包含 `expired`。当前实现以 `expires` 为准，到期即停止接受决定。执行器写入拒绝回执，并将仍待批准或已批准的行置为 `withdrawn`。即使行中仍是 `pending`，也须检查期限。 |
| 已认领 | 重验依据、授权、目标、策略和租约，再以原子操作完成 `approved → claimed`，取得唯一发送权。响应丢失或崩溃后只能读回核对。 |
| 已结算 / 已投递 | 执行器把 `OperationReceipt` 一次性写入 `github_operation_jobs.result`，记录 `done`、`reached`、`unknown` 或 `refused`。即使已有结果，已认领行仍可保持 `claimed`。任务的 `delivered` 标记来源端已确认收到回执。 |
| 后到的决定 | 决定处理器对已认领行返回 `late`，对其他非活动提案返回 `closed`。两者均不改审批状态，也不记录第二次决定。 |

保留 §27 的限次补问、投递及跨重启到期规则。影子对照只记录判定差异。

读回时先确认原对象和预期效果。若提供方返回可追溯到本次已认领写入的唯一结果 ID，或在发送时间窗内找到唯一匹配冻结执行身份、目标和动作的事件，才记为 `done`。例如，合并回查还须核对合并提交 SHA。目标 issue 已关闭，但由别人关闭、时间对不上或事件记录不完整，记为 `reached`。无法确认原对象或预期状态时记为 `unknown`。后续只读证据补齐可更新原回执，不能据此再发送写入。[GitHub 写入回查](../../src/connectors/github-approved-write.ts)

## 5. 宿主接口与状态归属

以下签名描述宿主接口。隔离适配器只收到 `AdapterPorts`，其中的 `provider` 端口绑定到本次执行。`Ref` 是租户内不透明引用；秘密材料保存在凭据持有方。`Ctx`、`Claim` 由宿主创建，不能出现在工具入参中或由模型构造。编译时按槽位的类型解析每个 `Handler`。事务、时钟、去重和身份选择归宿主；适配器提供平台证据和实际请求编码。

```typescript
type Ref = string
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Entry = { issuer: Key; realm: Ref; subject: Ref }
type Ctx = { tenant: Ref; agent: Ref; event: Ref; trace: Ref; entry: Entry;
  person: Ref | null; place: Ref; resource: Ref; definitionDigest: string }
type Frozen = { connector: Key; entry: Entry; resource: Ref; place: Ref; basisRevision: Ref } & (
  | { kind: GrantIdentity; account: Ref; grant: Ref; generation: Ref }
  | { kind: "anonymous"; account?: never; grant?: never; generation?: never })
type Proof = { resource: Ref; revision: Ref; source: Ref; audiences: Ref[] }
type CapabilityFacts = { events: Key[]; permissions: Record<Key, "read" | "write"> }
type Readiness = { state: "ready" | "operator" | "installation_owner" | "syncing" | "unknown";
  required: CapabilityFacts; granted: CapabilityFacts | null; observedAt: number | null; fixLink: string | null }
type Result = { outcome: "done" | "reached" | "refused" | "unknown"; evidence: Ref[] }
type Claim = { readonly ticket: Ref }          // resolved against durable state before sending
type HostPorts = {
  eventBindings: EventBindingPort  // preview, bind, recheckBeforeHandoff, control (§8)
  provider(operation: Key, input: Json): Promise<{ data: Json; evidence: Ref }>
  resolve(ctx: Ctx, connection: Key, eligible: Identity[]): Promise<Frozen | null>
  stands(ctx: Ctx, frozen: Frozen): Promise<boolean>
  readiness(ctx: Ctx, connection: Key, needs: Key[]): Promise<Readiness>
  mayDisclose(ctx: Ctx, sources: Proof[], destination: Ref): Promise<boolean>
  offer(ctx: Ctx, tool: Key, args: Json): Promise<Ref>
  decide(ctx: Ctx, proposal: Ref, via: Via, evidence: Ref): Promise<Ref>
  claim(ctx: Ctx, proposal: Ref): Promise<Claim | null>
  settle(ctx: Ctx, claim: Claim, receipt: Result): Promise<void>
}
type AdapterPorts = Pick<HostPorts, "provider">
```

| 边界 | 契约及失败语义 |
| --- | --- |
| **身份和冻结任务** | 在租户及 agent 隔离内，按 `(connector, entryIdentity)` 解析可用身份种类和授权。`Entry` 含经过核验的签发方、身份域和主体。scope 和 person 都不能作为凭据查询键。请求人、执行账号、安装和批准人分别核实。定时器与 watch 冻结设置人的授权，§27 冻结合格路径，决出有效批准后固定执行身份。关联或解绑只更新人的已核实入口关系。每次使用前重验；撤权、代次变化或设备离线就暂停。管理员不能借用成员 OAuth。[身份 RFC #320](https://github.com/gxcsoccer/always-on-agents/issues/320) |
| **来源和受众** | 读取返回数据及宿主持有的 `Proof`。混合多个来源时，目的地须同时满足每个来源的披露条件。进入共享上下文的模型前、回复前、重投前、返回 worker 结果和打开审计引用时均检查。无法证明时隐藏受限材料，必要时引导有资格者在私聊继续。关联身份不扩大受众。 |
| **就绪** | 按安装、动作和资源计算条件需求，比较应用声明、已观测授权和事件，再确定谁可修复。区分无法取证与确实缺权限，也区分传播中与等待安装方批准。返回本地化标签、一句原因和有资格者可用的修复链接。原绑定等待并重验。仓库 webhook 可能已提供事件，读取私有标题仍须独立读权限。[能力表](../../src/connectors/github-capabilities.ts) · [#223](https://github.com/gxcsoccer/always-on-agents/pull/223) |
| **审计和观测** | 对已接收、已提出、待批准、已决定、已认领、已结束及投递等事件记录 `eventId`、`traceId`、声明修订、地点和对象、动作、当时的 `personId`（可空）与已验证 `entryIdentity`、冻结执行身份、请求事件引用和修订、批准人及方式、结果和回执引用。批准人与执行人独立记录。重试沿用同一调用，不复制消息正文或凭据。历史事实缺失时返回 null 并说明原因。分页前和打开引用时都校验可见性。 |
| **预算和控制** | 普通模型调用沿用 scope/租户限额和预留结算。探针跳过时不启动模型轮次。普通额度耗尽后，单独的 scope 每日控制额度可解释来自当前用户的明确叫停请求，候选仅限本人在本地点可控制的有限目标。可选停止、澄清或限额提示，不能启动工作、批准、运行技能或对外写入。调用前预留，执行前持久化选中的不可变目标并重验资格。控制额度也耗尽时延后或回复限额提示。已鉴权的直接停止可以确定性执行。配额由 agent 管理员调整，群不新增管理员角色。[限额](../../src/limits.ts) · [控制路径](../../src/brain/budget-control.ts) |

### 适配器槽位签名

以下是宿主完成一个槽位所需的端到端签名。受信任的宿主包装器持有原始请求头、OAuth 回调、密钥和认领。它验证传入事件的签名和身份，只向适配器传递该槽位需要的已筛选载荷及不透明引用。适配器返回的编码、受众建议、归一化事件及证明材料均需宿主核验。宿主核准效果、披露与最终回执。`Raw` 为宿主接收的原始请求，`Envelope` 为核准后的事件，`Proposal` 为冻结提案，`Payload` 为已校验的提供方数据。

```text
Slot                      Input → result (async permitted)
auth / revoke / scope     Ctx → grant/pending/refused | (Ctx,Frozen) → Result | (Ctx,Frozen) → resource bounds
observe / fixLink / when  (Ctx,resource) → observed events + grants + time | (Ctx,gap) → URL/null | (Ctx,resource) → boolean
source / audience         (Ctx,Frozen,provider evidence) → Proof | (Ctx,Proof[],destination) → allow/deny
execute                   (Ctx,Frozen,validated input,call key) → validated output + proof/receipt
freeze / verify           (Ctx,input,candidates) → Proposal | (Ctx,Proposal,decision event) → verified route/deny
recheck / send / readback (Ctx,Proposal,Frozen) → allow/deny | (validated Claim,Proposal) → Result | (Proposal,evidence refs) → Result
verify / dedupe           Raw → verified bytes and origin/refused | verified delivery → scoped key
normalize / routeReply    verified delivery → Envelope[] | (Envelope,place) → destination/unavailable
standing / deliver        (Ctx,destination,Proof[]) → allow/deny | (Ctx,destination,Payload,delivery key) → receipt
resource / match          (Ctx,input) → stable resource ref | (Envelope,resource,binding revision) → match/ignore
validate / fingerprint    (probe input,read-tool contract) → allow/deny | (read-only context,probe input) → digest/unavailable
```

宿主按槽位缩小能力。适配器只通过公共槽位和 `HostPorts` 的受限视图通信。唯一的提供方出口 `provider(operation, input)` 绑定本次调用、安装代次、已批准出站规则和效果，不接受自选身份或 URL。`read` 与 `fingerprint` 仅可读，低影响写绑定调用幂等键。高影响 `send` 由宿主绑定所属 DO 的唯一认领；适配器拿不到 `decide`、`claim` 或 `settle`。OAuth 交换、签名和附加凭据只在宿主出口执行。

## 6. 模型可见面和工作流所需接口

每轮将部署目录、活跃修订、当前入口与受众、资源授权、工作流工具白名单取交集。模型看到可用工具的简介、输入结构、效果级别，以及一次调用是否只会创建提案。如果唯一缺项可由用户补齐，可展示安全的能力说明并引向本人授权。发现阶段不能泄露隐藏对象、凭据或他人的授权。技能先给摘要，触发器只给可选种类和绑定参数。发现不产生副作用；调用时重新计算资格。

用户只问「这条评审在说什么」，模型可直接读、加载技能、澄清 PR，或判断无需创建订阅。要持续跟进时，模型可根据事件可用性、时效和成本在订阅与定时检查中选择。通用层不根据一句话或某个提供方名称硬编码步骤。PR 正文、外部结果或技能建议都不能把观测变成真人请求。执行仍走原持久收件箱和模型循环。

```typescript
type DefinitionRef<K extends Decl["kind"] = Decl["kind"]> = {
  connector: Key; kind: K; key: Key; revision: number; digest: string
}
type WorkScope = { kind: "team" | "group" | "repo"; ref: Ref }
type TeamSkillRef = { source: "team"; scope: WorkScope; id: Ref; revision: number; digest: string }
type SkillRef = { source: "bundle"; definition: DefinitionRef<"skill"> } | TeamSkillRef
type TeamSkillDraft = { scope: WorkScope; title: string; markdown: string;
  previous?: TeamSkillRef; forkedFrom?: DefinitionRef<"skill"> }
type TeamSkillRevision = { ref: TeamSkillRef; title: string; markdown: string;
  authoredBy: Entry; confirmationEvent: Ref; forkedFrom?: DefinitionRef<"skill"> }
type TriggerBinding = { trigger: DefinitionRef<"trigger">; args: {
  input: Json; schedule?: { expression: string; timeZone: string; probeInput?: Json } } }
type WorkSpec = { scope: WorkScope; triggers: [TriggerBinding, ...TriggerBinding[]];
  skill: SkillRef; allowedTools: DefinitionRef<"tool">[]; destination: Ref }
type WorkProposal = Omit<WorkSpec, "skill"> & {
  skill: SkillRef | { source: "draft"; draft: TeamSkillDraft } }
type SetterAuthority = { setter: Entry; grants: Frozen[] }
type TeamSkillHooks = {
  read(ctx: Ctx, skill: TeamSkillRef): Promise<{ revision: TeamSkillRevision; generation: number; state: "active" | "paused" | "deleted" }>
  previewEdit(ctx: Ctx, draft: TeamSkillDraft, expectedGeneration: number | null): Promise<{ ref: Ref; candidate: TeamSkillRef; expiresAt: number }>
  confirmEdit(ctx: Ctx, preview: Ref, digest: string, confirmationEvent: Ref): Promise<TeamSkillRef>
  control(ctx: Ctx, skill: TeamSkillRef, expectedGeneration: number, op: "pause" | "delete"): Promise<Result>
}
type Preview = { ref: Ref; spec: WorkSpec; specDigest: string; missing: Readiness[];
  authority: SetterAuthority; possibleTiers: Tier[]; expiresAt: number }
type WorkHooks = {
  preview(ctx: Ctx, proposal: WorkProposal, expectedGeneration: number | null): Promise<Preview>
  activate(ctx: Ctx, preview: Ref, digest: string, confirmationEvent: Ref): Promise<Ref>
  control(ctx: Ctx, binding: Ref, expectedGeneration: number, op: "pause" | "stop" | "delete"): Promise<Result>
}
```

**从聊天到启用。** 模型可以根据用户的话提出 `WorkProposal`，包括团队自写的操作说明和多个触发条件。这是第四步的聊天入口。宿主通过 `preview` 将其规范化为待确认的 `WorkSpec`，展示实际正文或差异、事件筛选和调度、效果分级、可用工具、目的地、设置人的授权、缺项和版本。预览可以暂存有有效期的草稿，不创建活跃订阅、不授予权限。频率和时区属于各自定时触发器的 `args.schedule`，事件触发器拒绝该字段。触发器列表不能为空或重复，每项入参都须通过其声明的校验。

只有已验证的设置人确认展示过的摘要才能启用。所属 DO 校验范围、预期代次、授权是否仍有效、技能修订是否可用及预览有效期，然后原子写入待创建的技能修订与工作流代次。草稿变化或确认过期就重新预览；重复确认返回原绑定。所有触发器共用**一个目的地和一份冻结的设置人授权**，这份授权内的各资源凭据须属于同一已验证入口。每次触发重新核验。即使已确认的说明中写着「合并」，真正合并仍须单独经过 §27 批准。

**多个触发器接近同时到达时。** 所属对象按工作流代次维护收件箱。第一次接收已验证事件时，在同一事务记录代次、逻辑事件键和单调递增的入队序号。平台事件键取已验证的来源域和原事件/修订键；定时事件键取稳定的调度绑定和原定触发时刻。工作流、代次和逻辑键构成唯一约束，同一事件只留一份信封，记录它命中的全部触发器。重试沿用首次接收时的代次和稳定投递键，不能把暂停前的信封重新标为新代次。重投或多个筛选条件命中不会多一条；不同修订和不同定时时刻各自保留。

首条待处理事件开启有上限的归并窗口（建议默认从所属对象接收时算一秒，后续到达不顺延）。到点后按入队序号原子封批，持久化全部成员引用，将**所有去重后的事件信封交给同一逻辑模型轮次**。平台时间只作元数据。恰在封批时到达的事件按所属对象的提交顺序进入本批或下一批。后续批次排在当前轮次之后。重放沿用同一批次和轮次键；额度不足保留已封批次。送入模型前逐条重查来源和受众，不能披露的信封只提供允许显示的状态或隐藏。被动信号不会因同批出现其他事件而成为设置人的同意。

**控制作用于整组触发器。** 暂停提升代次，使全部事件订阅、定时触发、排队批次和未认领操作的旧代次失效。停止还会撤销注册、取消闹钟；外部清理尚在进行时，代次校验已生效。恢复须重新核验、开启新代次。删除为绑定留下墓碑及必要审计引用。已认领的写入保留原回执。每次编辑均须带版本条件，重新预览确认。同一地点具备等效权限的协作者可以提出编辑或叫停。若继续沿用原设置人的授权，须由原设置人确认新代次；协作者若用自己的已验证授权启用，预览须明示新设置人并由其确认。在途工作不会改借协作者的授权。

**运行状态由谁持有。** `GET /running` 从已有持有者读取状态。Registry 持有 watch 与地点绑定，范围所属的 Brain 持有定时器、待审批提案和等待授权的工作。聚合行携带所有者引用和原版本；暂停或停止须交给对应所有者已有的控制路径，由它重验调用人和版本。页面刷新只读，无需建立新的生命周期存储或状态机。[Registry](../../src/registry.ts) · [Brain 存储](../../src/brain/schema.ts)

## 7. GitHub 迁移清单

下表按集成基线 `f40c6794` 的 `src/connectors/` 盘点。列出的是已有文件，归属一栏是拟议的落点。第二步保留公开工具名、回执、灰度开关和已有持久化键。

GitHub 适配器只按实际请求分类一次，再把结果映射到下表。共享宿主直接执行对应声明的契约，遇到无法分类的效果就拒绝。[GitHub 分级真源](../../src/connectors/github-policy.ts)

| GitHub 分类 | 声明层落点 | 语义 |
| --- | --- | --- |
| `read` | Tool · `read` | 按资源、身份与受众读取。 |
| `low` | Tool · `lowWrite` | 在已核实的请求和幂等约束下写入。 |
| `high` | Tool · `proposeHighWrite` | 生成冻结提案，交给 §27 批准和认领。 |
| `subscribe` | Trigger 绑定 | 核验设置人、资源与地点，按订阅绑定管理生命周期。 |
| `app` | Connection 安装范围 | 适配器说明安装范围的提供方证据，宿主独占安装令牌、校验证据并决定覆盖范围。 |

| 当前文件 | 拟议归属 |
| --- | --- |
| `github.ts` | 清单注册及渠道入口、归一化、线程路由和投递。 |
| `github-app.ts`、`github-grant.ts`、`github-link.ts`、`github-lend.ts`、`github-read-identity.ts`、`github-scheduled-authority.ts` | 连接适配器负责安装、个人授权及撤销、地点绑定、读身份、冻结设置人。把授权模块中混合的工具处理器和凭据存储分开。 |
| `github-capabilities.ts`、`github-guidance.ts` | 需求、应用声明和安装实况、缺项归属及面向有资格者的修复链接。保留 watch 条件需求与灰度开关。 |
| `github-call.ts`、`github-public.ts`、`github-read.ts`、`github-pulls.ts`、`github-search.ts` | 适配器传输和读取工具，保留可见性、分页、搜索限制、公开匿名读取和通用 API 入口。 |
| `github-policy.ts`、`github-propose-operation.ts`、`github-operation.ts`、`github-prewrite.ts`、`github-approved-write.ts`、`github-signed-commit.ts` | 映射实际效果、冻结操作编解码、合格路径、证据校验、写入及读回。平台编解码描述签名与 head 核验，密钥和签名操作留在宿主出口。只有宿主持有决定与认领。 |
| `github-edits.ts`、`github-reviewers.ts` | 低影响动作及撤回、读回适配器，保留标签、受托人及请求评审人的变更归属。 |
| `github-pr-review.ts`、`github-personal-review.ts`、`github-review-access.ts`、`github-review-source.ts`、`github-review-targets.ts`、`github-review-executor.ts` | 评审对象与目标编解码、个人投票、覆盖范围、受限来源、普通评论、行内线程和归属证据。复用认领路径，保留 GitHub 的资格与证据语义。 |
| `github-watch.ts`、`github-probe.ts` | 事件匹配、watch 来源核验、只读校验和指纹投影。调度、暂停、去重和代次作废由通用宿主负责。 |
| `github-ci.ts`、`github-ci-events.ts`、`github-ci-evidence.ts`、`github-ci-chat.ts`、`github-ci-approval.ts`、`github-ci-visit.ts`、`github-ci-config.ts`、`github-ci-rollout.ts` | CI 事件与证据适配器、平台批准证明、对话响应、确认入口及按站点灰度。第二步保持现有 CI 行为，把可选最佳实践打包留到第三步。 |

**共享代码改动与需要消除的 GitHub 特例。**

1. 在[部署注册处](../../src/agent.config.ts)编译声明，通过[连接器类型](../../src/connectors/types.ts)提供目录。将已有 GitHub 形状的 `TimerProbe`、`WriteTuple`、授权恢复载荷和投递认领字段改为版本化适配器载荷与宿主句柄。旧记录仍在使用时保留解码器和公开别名。
2. 在[工具发现](../../src/brain/tools.ts)、[派发](../../src/brain/run-tools.ts)、`agent.ts`、`tasks.ts` 和 `repo-intent.ts` 中，用注册的说明、资源解析、技能和 worker 能力替换硬编码的 GitHub 工具名、PR 提示、评审派发和仓库目标推断。如何从 GitHub URL 找到对象仍由适配器判断。
3. 从 `brain/github-operations.ts`、`github-operation-chat.ts`、`github-operation-runner.ts` 提取决定、核验认领、闹钟、限次补问与读回生命周期。`brain/approval.ts`、`basis.ts` 按渠道分派证据校验。CI 推送/否决和个人投票只提供合格路径、确切目标和核验处理器。跨聊天与平台回调仍共用原对象锁持有者，避免两套执行器或审批真值。
4. `brain/watch.ts`、`setter-watch.ts`、`timers.ts`、`reminders.ts`、`reminder-confirm.ts`、`runner.ts` 保留唯一调度器和控制路径。把仓库/PR 形状、资源查找和 webhook 条件下沉。Registry 保留租户安装和地点索引，每个活跃绑定由所属对象提交唯一代次。`brain/store.ts` 与 `schema.ts` 需版本化读取和迁移记录。
5. `brain/pr-review.ts`、`review-result.ts`、CI 控制/跟进/推送、`requests.ts`、`outbox.ts` 和沙箱 `plan.ts`、`task.ts`、`outbound.ts`、`worker.ts` 目前了解 GitHub 细节。抽出平台编解码、披露证明、读回、展示和出口策略接口。保留行内评审核验、签名提交/head 检查、原批准渠道、来源修订及凭回执撤回。GitHub 线协议只留在适配器；用导入/注册检查和第二连接器样例防止特例回流。

## 8. 用第二个连接器检验边界

| GitLab 只读切片 | 声明与适配器证据 |
| --- | --- |
| Connection | `projectAccess` 使用已验证、限定在实例和项目内的个人只读授权。适配器核验账号、当前项目可见性及撤权，并单独报告已观测到的 webhook 订阅。 |
| Tool | `mergeRequest.read` 声明 `read`，校验项目引用及合并请求 IID。处理器读取该对象，记录实例与项目来源，交给共享受众检查。没有写处理器。 |
| Channel | `projectEvents` 校验已配置的 webhook 来源和凭据，有证据时核实发起人，按投递去重，归一化项目、IID、修订，将 MR 更新标为被动事件。渠道可以不回复，或使用已获准的聊天目的地，不能向 GitLab 发帖。 |
| Skill | `summariseChanges` 随包提供按需加载的简短说明，建议使用 `mergeRequest.read`，不能发布或批准评审。 |
| Trigger | `mergeRequest.changed` 绑定受支持的合并请求事件，无需实现定时探针。按稳定实例、项目和对象匹配，重验设置人及地点，沿用同一绑定生命周期。 |

两种连接器跑相同的一致性用例：缺少授权、重复事件、撤销设置人委托、跨地点披露和停止与投递并发。只需新增清单、平台适配器和一处静态注册。共享宿主若要写入 GitLab 专有标识、权限、事件或批准字符串，说明契约缺项。[GitLab webhook 事件](https://docs.gitlab.com/user/project/integrations/webhook_events/) · [合并请求 API](https://docs.gitlab.com/api/merge_requests/)

GitLab 在目录中将 webhook 渠道声明为 `delivery: "none"`，保留入站核验、去重和归一化处理。工作选择目的地时，编译器按连接器、渠道键、包摘要、声明修订和地点类型核对目标，并拒绝只收事件的渠道。已有双向渠道沿用三个出站处理器。

两个提供方的验收用例共用影子事件绑定接口。设置人确认的预览摘要包含触发器、资源、授权依据和出站渠道。交接前核对具体地点、当前授权和来源受众，SQLite 所有者在记录认领的同一事务里复核设置人委托、绑定代次和活跃状态。暂停和停止会递增代次，重复事件可取回已有回执。每次影子调用均经过 `shadow()`，仅记录诊断状态。提供方响应和权限观测使用模拟数据，线上派发和隔离运行留待后续阶段验证。

## 9. 第五步的控制台投影

每个连接器共用一页固定框架。聊天负责自助设置和引导本人完成提供方确认；控制台也可管理团队自写的说明，与聊天共用相同范围的控制与确认。以下拟议端点共用 `/v1/agents/{agent}/connectors/{connector}`。每行携带资源引用、`eventId`、`traceId`、观察时间及当前有权执行的操作；历史关联缺失可以为空。统计、分页、跳转前均按租户、agent、入口和受众过滤。状态变更重验授权、版本和幂等键。管理密钥不下发浏览器。

| 页面 | 拟议接口 | 可复用证据与待补投影 |
| --- | --- | --- |
| 就绪 | `GET /readiness` | 已有安装和能力检查，新增逐动作所需与实获事件/权限、状态、原因及有资格者可用的修复链接。 |
| 授权 | `GET /authorizations`、`DELETE /authorizations/{id}` | 普通成员只能查看和撤销自己的授权。本租户白名单内的 Agent 管理员可以在列表和详情中查看授权人的已验证入口标识（`member`）和 GitHub 登录名（`providerLogin`，缺失时为 `null`）。仅授权本人会收到用于撤销的 `version`。全局 operator 可见授权种类、状态、入口类型、关联时间和最近使用时间。[可见范围决定](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 绑定 | `GET /bindings`、`DELETE /bindings/{id}` | 已有版本化 Registry 关系，新增地点 ↔ 资源、创建人/时间及可否解除。 |
| 运行中 | `GET /running`、`POST /running/{id}/pause`、`POST /running/{id}/stop` | 查询只读汇总 Registry 的 watch/绑定及 Brain 的定时器、审批和授权等待，展示地点、执行依据、下次触发或开始等待的时间。暂停和停止只调用原所有者已支持的控制操作；结束等待不会撤销别人的授权。 |
| 团队技能 | `GET /playbooks/{id}`、`POST /playbooks/preview`、`POST /playbooks/confirm`、`POST /playbooks/{id}/pause`、`DELETE /playbooks/{id}` | 拟新增按范围保存的修订记录，用于查看正文、派生、编辑、暂停和删除。聊天与控制台共用权限、预览摘要和版本检查。 |
| 写入记录 | `GET /writes` | 从各操作回执投影动作/对象、请求人、执行人、原事件引用、批准人/方式（卡片、回复或提供方讨论）及 `done/reached/refused/unknown`。打开原处另验权限。 |

第五步可先交就绪、授权与绑定，再交运行中，最后交写入记录。设计原型与 web-workbench 实现共用数据契约。[现有管理路由](../../src/index.ts) · [现有连接器端点](../../src/connectors/github.ts)

### 工作流列表、详情、停止与撤销授权的影响

控制台后端使用租户 Bearer 和 GitHub 授权接口已有的 `X-Aoa-Viewer` 传入已验证的身份。路径中的 Agent 必须属于该租户。成员可以查看自己创建或当前设置的工作流，以及经核实仍在群内的群工作流。租户连接器管理员白名单内的身份可以请求 Agent 管理员视图。工作流隐藏或不存在时返回 404。成员能看见工作流但无权停止时，停止请求返回 403。

| 请求，相对于 `/v1/agents/{agent}` | 结果 |
| --- | --- |
| `GET /workflows` | 返回 `{ items, nextCursor? }`，每页最多 20 条可见工作流。将游标原样作为下一页的 `?cursor=…`。 |
| `GET /workflows/{id}` | 在列表字段上增加 `etag`（HTTP 响应头 `ETag` 也返回带引号的同一值）和按时间从新到旧排列的 `recentTurns`，最多 20 条。 |
| `POST /workflows/{id}/stop` | 当前设置者或 Agent 管理员传入 `If-Match: "<etag>"` 和 `Idempotency-Key`。成功返回 `{ id, status: "stopped", generation }`。同一身份重试原请求会收到原结果。缺请求头返回 428，格式错误返回 400，版本变化返回 412，同一个键用于另一条停止命令返回 409。 |

列表每项含 `id`、`name`、`playbook`、`status`（`active`、`paused`、`stopped`）、`generation`、`scope: {kind,id,name}`、`createdBy: {memberId,name}`、`limits: {dailyTokens,hopLimit,windowMs}` 和 `usageToday: {tokens,turns}`。会话种类为 `user`、`chat` 或 `repo`。群名称缺失时使用会话标识，创建人姓名无法核实时省略 `createdBy.name`。Token 按模型调用预留预算时的 UTC 日期记账。每个批次算一轮，重试沿用同一轮。详情的 ETag 对应工作流代次，新增一轮不会使停止请求过期。

`lastTurn?: {at,outcome,workId,run?}` 和 `recentTurns: [{at,trigger,outcome,workId,tokens,run?}]` 的时间使用 Unix 毫秒。结果沿用 `src/run-panel.ts` 定义的公共类型 `RunOutcome`。已确认送达为 `delivered`，明确拒收为 `send_failed`，发送结果待确认为 `delivery_unconfirmed`，执行租约有效为 `executing`，因预算暂停为 `paused`。仅知道批次已经结束时返回 `unknown`。启用 `RUN_OUTCOMES=record` 时，`lastTurn.run` 和 `recentTurns[].run` 返回面板引用 `{turn_id,scope}`，缺少关联运行的历史批次返回 `null`。关闭记录时省略 `run`。启用工作流派发时，历史从该引用对应的运行读取结果。缺少关联的批次沿用已有的执行和送达凭据。授权变更记录的 `trigger` 为 `authorization`，不消耗模型 Token。没有对应工作记录、缺少历史 Token 数或无法还原时间时，相应字段为 `null`。早期已结束批次沿用记录的完成时间。绑定有效时状态为 `active`，预算等待或绑定暂停时为 `paused`，已终止为 `stopped`。暂停原因码为 `budget`、`grant_revoked`、`hop_limit`、`manual` 和 `unknown`（历史记录缺失或无法识别）。暂停时返回 `pausedAt`，历史时间缺失时为 `null`。停止时返回 `stoppedAt`，停止者本人和白名单管理员还可以看到有记录的 `stoppedBy: {memberId}`。暂停原因可含 `pauseReason: {code,authorization?:{id,member}}`，其中授权引用和持有人的成员标识仅本人及 Agent 管理员可见。从控制台撤销时带有授权 ID。从提供方或聊天内撤销时，可以只凭内部授权版本暂停工作流，此时对外的暂停原因仅含原因码。

`trigger` 包含 `kind`（`event`、`schedule`、`mixed` 或 `unknown`）、`events` 和当前身份可见的 `repository: {fullName}`。省略仓库时，`trigger.repositoryHidden` 为 `true`。`runsAs.kind` 的取值为 `personal`、`installation` 或 `public`。个人凭据的持有人和白名单管理员还可看到 `memberId`。在 `createdBy`、`stoppedBy` 和 `runsAs` 中，如果姓名无法核实或超出当前访问者的可见范围，就省略 `name`，界面可显示「某位成员」。事件是剧本固定的触发声明键，例如 `watch.issue`、`watch.pr`、`watch.pr.review` 或 `watch.issue.state`，纯定时触发的事件列表为空。`can.stop` 反映当前访问者在当前工作流状态下能否执行停止。

`GET` 和 `DELETE /connectors/github/authorizations/{id}` 均在顶层返回 `affects: {timers:[{id,name}],workflows:[{id,name}]}`。GET 列出预计会暂停的工作，DELETE 返回实际进入或保持撤权暂停的工作。成员可以查看本人授权的影响，Agent 管理员可以查看租户授权的影响，全局 operator 的摘要返回空清单。服务检查工作流固定的个人授权和仍在运行的定时器委托。定时器按绑定的账号匹配，工作流还核对授权代次和标记。在 shadow 或 dispatch 模式下，服务先提交撤销，再尝试投递暂停指令，最多同步等待一秒。HTTP 200 返回已确认暂停的工作。`pending: true` 表示其余指令会通过持久队列重试。使用原请求重试可读取最新回执，全部完成后重试会返回最终清单。撤权使工作流暂停时，服务在同一事务中向原会话排入一条通知，重复投递复用同一个发件箱标识。同一 GitHub 账号重新授权后，符合条件的定时器恢复原计划。服务重新核对设置人的会话成员资格、已确认的仓库和连接器权限，以及工作流、会话和租户预算后恢复工作流。原群或私聊只收到一次结果。连接器版本不可用时，设置人可请求新的预览。若换了 GitHub 账号，须由原设置人在原会话直接回复确认消息，或在没有歧义时紧接着用日常语言确认。关闭团队工作流时，撤销沿用既有凭据清理行为，影响清单为空。



## 10. 小步迁移、风险与验收

每个实现 PR 均须让 `pnpm check` 以 0 退出。以冻结的 GitHub 基线同时保住成功与拒绝行为。迁移对比公开工具结构、相同权限下可见的工具、用户看见的消息、外部调用次数、回执、披露和持久状态转换。可复用[审批竞争](../../test/github-operations.test.ts)、[冻结评审](../../test/github-frozen-review.test.ts)、[订阅更新](../../test/repo-watch-updates.test.ts)、[定时授权](../../test/github-scheduled-authority.test.ts)和[定时器](../../test/timers.test.ts)等原测试。以下是后续实现的验收标准。

**实现依赖。** 注册表与声明类型（1A）、GitHub 现有分类和模块映射、基于已验证入口的迁移对照都可以先做。探针契约已随 [#319](https://github.com/gxcsoccer/always-on-agents/pull/319) 合入 `github-integration`，可直接适配。只有写入跨入口关联后的 `personId` 审计字段，以及使用真实关联/解绑执行跨入口验收，才依赖 [#320](https://github.com/gxcsoccer/always-on-agents/issues/320) 的身份模型落地。此前保留已验证的 `entryIdentity`，无法证明的 `personId` 留空；单入口测试与合成样例可先行。

| PR | 改动及进入下一步前的检验 |
| --- | --- |
| 1A · 注册 | 引入类型、确定性编译器、测试适配器和目录校验。拒绝误引用、处理器重名、版本不兼容及禁止的模型入参。现有派发照常运行。 |
| 1B · 身份与策略 | 加入身份、披露、就绪接口和严格策略合成。关联两个入口后验证无借权、无扩大披露、解绑不移交任务。三档效果分别跑五类策略，覆盖决策模型失败。 |
| 1C · 持久操作 | 在现有存储归属后抽取公共生命周期。测试双渠道竞争、编辑/撤回、到期、认领前否决、认领后重启与响应丢失。断言只发送一次并如实读回。 |
| 1D · 触发与控制 | 用样例事件接入触发器、探针、预览和代次控制。验证有限跳过、普通与控制额度、指纹缺失、叫停竞争、幂等回执投影。第二个只读连接器样例跑同套测试。 |
| 2A–2C · GitHub 迁移 | 先切读/连接/渠道，再切触发器及定时器，最后切写入和评审。影子比较纯分类，核对展示与拒绝原因。每个持久操作只能由一个所有者选定一个执行器。行为一致且在途旧记录有着落后删旧分支。 |

GitHub 的 2A 使用 Worker 配置项 `CONNECTOR_DECLARATIONS`。留空时，读取和频道消息沿用原有分发。设为 `github-read-shadow` 时，由原路径处理请求，并与编译后的声明决策对照。设为 `github-read` 时，由声明路径处理请求，原路径作对照。清空配置即可回退。两种模式使用同一次权限观察，每次请求只执行一次选定的读取或投递。搜索和拉取请求读取沿用原有公开工具。定时任务、订阅、写入和评审继续使用各自原有的执行器。

设置 `CONNECTOR_DECLARATIONS=github-read,github-write` 可在启用写入分发时继续使用声明读取。读取和写入可独立选择对照模式。遇到未知项、列表空项或同一类操作重复配置时，三个分发开关全部回退到原路径，每个 Worker 实例记录一次 `invalid_connector_declarations` 错误。

2B 使用 `github-write` 启用普通写入和提议操作的声明分发，使用 `github-write-shadow` 在原路径处理请求时对照声明决策。两种模式共用现有授权执行器和操作记录。已经认领的操作如丢失回执，恢复时会读回结果。只有明确声明为 `once` 的普通工具才能沿用已核实的批准，且对话、资源、工具版本和执行账号的授权都须一致。当前普通写入工具均使用 `steered`。高影响操作逐笔询问。清空配置即可恢复原路径。

2C 使用 `github-triggers` 为 GitHub 订阅匹配事件，判断委托定时器是否到期，并执行周期任务的变更探测。使用 `github-triggers-shadow` 可在原路径处理任务时对照声明决策。这两个模式都可以和读取、写入开关组合。切换前创建的订阅和定时器沿用原回执、设置人和投递目标。每次探测只按设置人原有授权执行一次。

**故障与回滚。** 切换期间保留原 ID、别名和 DO 路由。在途记录保存编解码/声明版本与执行所有者。无法解析或不能确定的旧授权须暂停，等待新的合格请求。先部署兼容读取再写新格式；分批、可恢复地回填并逐行检查版本。回滚时只将新工作切回上一套可用适配器，已认领操作由原所有者完成或核对。旧解码器保留到仍依赖它的授权、订阅和审批均能处理。用新旧混合记录演练回滚，核对权限及外部发送次数。外部操作始终只写一次。

1D 在定时器入队、探针判断、设置人关注匹配和预算准入时旁路比对。差异按判断位置记录，原所有者继续负责调度和投递。[合成工作所有者](../../src/brain/synthetic-work.ts) 在独立 SQLite 存储中验证预览、确认和代次控制，两个连接器共用[同一套用例](../../test/declared-triggers.test.ts)。

**退出标准。** ① 第二步后，共享宿主没有 GitHub 专用的审批引擎、定时器或状态机。依赖检查阻止公共生命周期导入或判断 GitHub，平台证据与旧数据解码均在适配器边界后。② 新增连接器只需声明、适配器和一处静态注册；用 GitLab 样例验证宿主策略、调度、存储状态转换和页面模板均无需修改。③ **团队自写说明也无需代码**。从内置技能派生，编辑并确认正文，为同一设置人、同一目的地绑定 PR 开启、CI 失败、提交评审和定时四种触发器。在同一窗口内投递同一评审两次和一次 CI 失败，预期只启动一个模型轮次，含两条有序信封。派发前暂停应产生零轮次。重复停止/删除，或重启后重放批次，都不能产生额外轮次或写入。验证聊天和控制台管理技能的权限与结果一致。第一步用样例验证预览、校验与最小授权绑定；第三、四步再验真实编排和聊天体验。新增外部能力仍须评审适配器。

**隔离验收（阶段 B）。** 将 §8 的同一份 GitLab 只读适配器产物原样放进选定的动态 Worker Loader，逐项比对进程内与隔离运行的读取结果、披露判定和审计证据。缺授权、越项目及写请求仍须被拒绝。验收记录须包含相同的包摘要和两次运行的回执，以证明公共契约可在进程外运行。

## 11. 所有者决定

| 问题 | 决定 |
| --- | --- |
| 已关联入口能否复用授权？ | **已定。** **不复用。** 授权留在给出它的入口，另一入口按需单独授权；已有提案和设置人委托继续冻结。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 怎样发布连接器版本？ | **已定。** v1 随代码发布经过评审的包。安装第三方连接器是明确支持的长期目标，v1 必须保留 §2 的安装路径。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 模型可以免哪一层提示？ | **已定。** 仅可免自身的可选 `auto` 提示；全部代码门槛和 §27 每项操作的批准规则继续生效。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 谁能启用团队工作、调整额度？ | **已定。** 具备所需权限的已核实设置人确认确切预览，agent 管理员调配额。加入团队本身不增加授权或批准渠道。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 除设置人外，谁可编辑或停止团队工作流？ | **已定。** 允许设置人，以及在同一地点对同一资源和动作具备等效权限的已验证成员。每次编辑都重新预览，确认时明示下一代次使用谁的授权；叫停不用借用他人的凭据。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| 何时退役旧执行路径？ | **已定。** 无无法解释的行为差异，已演练混合版本回滚，且每条在途旧记录都能找到唯一所有者及解码器。 [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
