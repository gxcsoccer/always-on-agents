# 控制台会话目录与跨会话的全部工作

[English](console-channels.md)

## 从侧栏进入哪里

**全部工作**列出当前用户能看的各处任务和运行记录。角标只数仍等本人作答的事项。新评论、失败的运行和正在执行的任务都能进列表，本身不会增加角标。现在的网页入口只向一个 Brain 读取当前网页成员的私有任务。同一任务及其关联轮次在列表中占一行，同一绑定的多次触发各占一行。[网页路由](../../src/web/http.ts) · [工作记录](../../src/web/works.ts) · [现有排序](../../src/web/work-list.ts)

**工作流**列出整个智能体的持续绑定。用户用同一个类型筛选器切换全部、**定时**和**事件触发**。前者标识定时器，后者标识团队工作流。有定时补偿的工作流保留工作流类型，详情列出具体触发方式。每行显示名称、所在会话、获准展示的设置人、启用／暂停／已停止、已知暂停原因、已有预算和最近一次可见运行。进入具体会话后，按会话筛选这张表。点击可见的运行引用，在当前页面打开运行详情面板。定时器和工作流各自保留原有的详情、停止入口和权限检查。

侧栏也可直接进入飞书群、私聊、GitHub、Webhook 和网页。Slack 的私有频道用成员资格保护频道内容。GitHub 的通知收件箱可以按收到通知的原因筛选，例如有人请求我评审。这里采用下表中的会话可见性和待办归属规则。[Slack 频道可见性](https://slack.com/help/articles/360017938993-What-is-a-channel) · [GitHub 收件箱筛选](https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters)

## 谁能看到一个会话

网页和 Bearer 请求都通过 `connectorViewer` 解析当前租户、智能体、登录所用身份及已核实的身份关联。可见性管到会话 ID、名称、行、链接、数量和角标。管理员可以发现本智能体的群及群下的来源、绑定，也能看到自己当前身份的私聊。其他人的网页和飞书一对一会话全部排除，继承来源名、列表和数量也不能透露私聊的存在。已经单独知道某次运行时，查看和停止仍由原接口鉴权。[身份解析](../../src/connector-viewer.ts) · [运行接口](../../src/run-panel-route.ts)

| 所在位置 | 读取条件 |
| --- | --- |
| 网页或飞书一对一 | 会话所有者的签发方、身份域、主体及入口须与当前登录身份匹配。身份关联阶段 A 只合并能访问的群、来源和绑定。被关联身份的私聊、任务、运行、标题、来源名、ID 和角标计数均不可见，须等阶段 B 另行获批。[身份关联 RFC](https://github.com/gxcsoccer/always-on-agents/issues/320) |
| 飞书群 | 成员按应用和租户，用符合条件的飞书身份调用 `standsInChat` 实时确认在群。已核实的智能体管理员可按角色读取群目录。凡依赖成员资格的读取，若资格未知，则隐藏整群、从属项以及它们对所有计数的贡献。 |
| GitHub、Webhook 来源，定时器或工作流绑定 | 继承所属群或私聊的规则，管理员同样受私聊限制。一个仓库绑定两个群时，两条归属关系分别检查。隐藏归属尚未明确的条目。定时器属于创建它的会话。 |

群成员资格逐次实时核验。退群在下一次读取时生效。对进行中的读取，先收集所有者返回的摘要，在响应前按受众做最后一次资格检查，同一请求复用结果。序列化前比对成员和身份关联版本。如果此时已收到变更，则丢弃相关行和数量。如果退群恰在最后一次实时核验之后、变更事件到达之前，本次响应可能反映核验瞬间的权限，下次读取重新核实。将来引入跨请求缓存须另行评审，并说明其 TTL 会延长此窗口。新成员通过成员事件或本人的已验证交互进入反向索引。[成员资格实现](../../src/connectors/feishu-docs.ts)

`bindings?place=`、`works?place=`、新详情接口及失效游标共用查看者范围内的解析流程。未知、无权、失效及已过期的句柄走同一未命中路径，都返回 HTTP 404 和 `{"error":"unavailable"}`，响应头一致，不带缓存校验值。避免按提交的 ID 查询全局存在性、调用供应方、跳转或给出不同诊断。最终资格检查按已授权候选受众进行，独立于请求中猜测的 ID。游标失效时，界面可重新加载首页。测试对照真实但不可见的 ID 和虚构 ID 的状态码、响应字节、调用路径及耗时分布。既有直达接口保留原协议。

同群成员可看到他人任务中允许公开的标题、结果和时间。标题源自私聊输入时，用中性的工作类型。原因所指的人、停止人、凭据、发送尝试及步骤详情按运行面板裁剪。首轮试用时，其他成员看不到步骤列表。[工作流可见性](../../src/brain/workflow-console.ts) · [运行面板](../../src/run-panel.ts)

## 会话和工作索引

Registry 按租户保存候选会话、所属受众和以 `(tenant, kind, id, place)` 为键的绑定。工作流复用既有 scope 索引。定时器所有者发布创建、改期、暂停、恢复和停止变更。所有者在同一事务里写业务变更、待同步项、稳定操作 ID 和单调递增的版本。闹钟重试到 Registry 确认，删除标记阻止旧更新复活记录。候选条目只保留索引信息。私有标题、提示词、凭据和请求正文留在所属 Brain，由其鉴权后批量返回允许展示的字段。[工作流目录](../../src/workflow-index.ts) · [Registry](../../src/registry.ts)

已验证的会话活动或安装绑定负责登记地点。按个人身份、候选群关系及从属地点建立反向索引。管理员使用独立的群目录索引。解绑、退群更新相应条目并推进版本。可恢复的闹钟每轮最多回填 12 个所有者，重扫扫描期间变化的区间，按租户记录完成状态和同步延迟。

上线第二阶段加入工作键、所有者版本、地点、来源、粗粒度状态、更新时间和决定的接收人。任务和关联轮次共用一行，保留带 scope 的运行引用。每次独立触发保留独立键。只归并当前查看者按私聊规则获准使用的反向索引，先确认候选受众，再读取它的工作键。禁止扫描租户总表后再排除他人的活动。不可见的新增记录占用零个候选名额，也不会改变游标、缩短结果页或产生空的续页。群成员身份无法核实时，排除整组及其计数。配额导致请求无法完成时，按固定规则要求重试，响应不携带部分列表或取决于候选活动的游标。

## 读取成本与分页

以下是试用阶段每次 HTTP 请求的上限，含内部重试。默认每页八行，最多四个并发调用，工作列表每页每个地点最多四行。各接口按所有者批量读取。任何单次请求都不遍历所有 Brain。

| 路由 | 返回行数 | 可见候选键 | 独立实时群检查 | 实际飞书请求 | Brain 批量调用 |
| --- | ---: | ---: | ---: | ---: | ---: |
| `places` | 20 | 32 | 2 | 6 | 4 |
| `bindings` | 20 | 48 | 2 | 6 | 6 |
| `works?view=all` | 20 | 64 | 4 | 12 | 8 |
| `works/badge` | 1 个结果 | 64 | 2 | 6 | 4 |

一次单页证明通常需要三次 IM 调用。当前 `personInChat` 最多读取 50 页，令牌失效时还能从第一页重试一次，包含群信息等调用时，一次核验可能发出约 104 个请求。`standsInChat` 须把同一请求预算传到 `chatFactsFor`、`personInChat` 及底层 HTTP 和令牌函数。每次发送前原子扣减，涵盖并发的两项群信息查询、成员翻页、取令牌及失效重试。重试只能使用剩余额度。耗尽即返回资格未知，授权结论仅在同一请求内复用。

试用阶段仅支持最多 100 人的群成员证明，一页成员名单必须完整。如果还有下一页或名单完整性无法证实，则该群和从属项资格未知，数量也一并排除。即使用户出现在第一页也遵循这条规则。飞书 `is_in_chat` 检查令牌所代表的身份。本连接器用租户令牌时只能证明机器人在群，群成员列表接口每页最多 100 人。支持更大的群需要另行评审资格证明或扩大试用范围。[获取群信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get.md) · [机器人是否在群里](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/is_in_chat.md) · [群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get.md)

每个应用和租户最多允许**两位已登记的查看者同时试用**，网页与 Bearer 共用名额。每人每滚动分钟最多发起六次路由请求，可突发四次，各标签页和后台合计最多 48 次实际调用。同时打开四个入口最多消耗 6 + 6 + 12 + 6 = 30 次。再翻一页工作并刷新一次角标，最多增加 12 + 6，合计 48 次。两人最多用 96 次，低于全租户每分钟 100 次的控制台限额。各工作进程共用调度器，每个滚动秒最多放行五次实际调用。两人同时打开的最坏情况为 60 次，约需 12 秒的调度时间。已受理的页面排队，完成一项即展示一项。合并多标签页的重复加载和角标刷新。更多翻页或后台重试须使用剩余额度，必要时延后。不跨请求缓存成员资格。应用与租户的实际额度更低时，下调控制台的共享上限。飞书对这三个 IM 接口分别规定每分钟 1,000 次、每秒 50 次。即使所有调用集中于一个接口，控制台最多用掉其公开限额的十分之一。开读前核实应用实际配额及后台负载，预留既有流量，遵从供应方退避，鉴权请求另扣所属接口配额。限流返回 429，固定 10 秒后重试。[请求实现](../../src/connectors/feishu-api.ts) · [获取群信息](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get.md) · [机器人是否在群里](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/is_in_chat.md) · [群成员列表](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get.md)

按首屏快照中是否等本人作答、更新时间倒序、地点及工作 ID 升序排列。两页之间收到答复时，条目保留快照位置，显示当前状态和能否作答。刷新首屏纳入新活动。客户端只持随机游标句柄，无法从中读出任何候选键。服务端状态绑定租户、智能体、当前身份、身份关联版本、筛选条件、快照和下一个合格位置。因单地点上限被延后的可见行留待下一页。游标 15 分钟到期。身份关联版本变化、回收或到期都走统一未命中路径，重新加载首页。每个授权受众最多保留 4,096 条旧版本和删除标记，每位查看者最多八个活跃游标，达到上限或 15 分钟即回收。删除仍被引用的版本前，先让最旧的受影响快照失效。无关私聊的活动高峰不能挤掉当前查看者的游标。

角标按工作键去重，只计入明确要求当前用户作答、所属会话可见且所有者仍允许本人作答的决定。阶段 A 排除关联方私聊。阅读不清除，作答、取消、到期由决定所有者更新。可证明时给出准确数值，已证实 100 个可见事项时可显示 `100+`。打开时读取一次，可见期间最多每 60 秒轮询一次。按查看者和版本合并失效事件及并发读取。`pending` 可在同一预算内每 10 秒推进一次，最多 60 秒。发布数值前实时确认已计数的受众。配额、资格或超时导致无法确认时，丢弃部分计数和旧值，本轮不显示数字，待下一次定期计算。成员或身份关联变化使结果失效。第二阶段 shadow 期间只展示当前网页私聊的 `attentionFor` 角标。进入 read 后只用服务端角标，pending 和空值同样由它决定。回滚时一次切回旧来源。[当前角标计算](../../apps/console/src/main.tsx) · [待办判断](../../apps/console/src/work.ts)

## 读取接口与上线

网页会话 `/v1/web/agents/{agent}/…` 和 Bearer `/v1/agents/{agent}/…` 共用以下协议。列表接受不透明游标及可选筛选项。`GET bindings` 按 kind、place 筛选。`GET works?view=all` 按 channel、status、place 筛选。定时器是工作来源和绑定类型，侧栏中「工作流」是定义列表的唯一入口。`Person.ref` 是只对当前查看者有效的内部导航句柄，没有可访问目标时省略，严禁放入供应方 ID。定时器可省略预算。只要最近运行的摘要允许展示，列表即可显示结果和时间，详情引用可为空。整次运行不存在或需要隐藏时，摘要整体为 null。暂停原因沿用原生按查看者裁剪的字段，包括限制受众的通知送达提示。普通群成员若非被撤销授权的所有者，则省略整个授权对象，包括 `id` 和 `member`。在获准读取的会话中，沿用原生管理员或匹配授权所有者的投影。[原生字段裁剪](../../src/brain/workflow-console.ts)[原生工作流类型](../../src/workflow-types.ts) · [运行引用](../../src/run-panel.ts)

```ts
import type { RunReference, RunOutcome } from "../../src/run-panel"
import type { WorkflowItem } from "../../src/workflow-types"

type Channel = "feishu_group" | "feishu_dm" | "github" | "webhook" | "timer" | "web"
type Place = { id: string; channel: Exclude<Channel, "timer">; name: string }
type Person = { name: string; ref?: string }
type BindingSummary = Readonly<{
  kind: "timer" | "workflow"
  id: string
  name: string
  place: Place
  setter: Person | null
  standing: "active" | "paused" | "stopped"
  pauseReason?: WorkflowItem["pauseReason"]
  budget?: { dailyTokens: number; usedToday: number }
  lastRun: { run: RunReference | null; outcome: RunOutcome; at: number } | null
}>
type WorkSummary = {
  id: string
  source: Channel
  place: Place
  title: string
  outcome: RunOutcome | null
  status: "open" | "waiting" | "finished"
  updatedAt: number
  startedAt: number | null
  endedAt: number | null
  needsMe: boolean
  run: RunReference | null
}
type Page<T> = { items: T[]; nextCursor: string | null }
type Badge = { count: number } | { atLeast: 100 } | { pending: true }
```

后端和控制台架构均批准后，按智能体分两阶段启用。

1. `CONSOLE_CHANNEL_DIRECTORY=off|shadow|read` 负责会话及绑定的采集、回填，随后开放 `GET places`、`GET bindings` 和相应侧栏。shadow 核对原生行、重放延迟和鉴权，不开放新读取或界面。
2. 第一阶段影子结果通过评审并开启读取后，`CONSOLE_CROSS_PLACE_WORKS=off|shadow|read` 先影子采集工作键，随后开放 `works?view=all`、`works/badge` 并切换界面。开放前核对可见行、重复项、角标、成员变动、成本及供应方限流。回滚先关第二阶段读取，再关第一阶段读取。各自的采集可独立停用。两个开关均关闭时，既有接口状态码、响应头、正文字节及调用行为不变，新增接口不可用。

验收覆盖网页与 Bearer 一致性、管理员看不到他人私聊、关联方私聊的 ID 和角标均不可见、群资格未知时隐藏从属项、请求中途退群、解绑后游标失效、决定变化时保持排序及旧版本回收。给无关的私聊加入大量活动，比较可见页面序列、角标和调用次数。覆盖 200 个候选群、100 人及 101 人的群、最后一次允许的调用恰遇令牌过期、两名查看者同时打开页面及轮询。核对供应方实际调用、首屏耗时，以及第三人不消耗试用配额。重放定时更新，并与现有网页私聊结果对照验证上线及回滚。
