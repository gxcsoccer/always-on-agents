# 控制台会话目录与跨会话的全部工作

[English](console-channels.md)

## 从侧栏进入哪里

**全部工作**列出当前用户能看的各处任务和运行记录。角标只数仍等本人作答的事项。新评论、失败的运行和正在执行的任务都能进列表，本身不会增加角标。现在的网页入口只向一个 Brain 读取当前网页成员的私有任务。同一任务及其关联轮次在列表中占一行，同一绑定的多次触发各占一行。[网页路由](../../src/web/http.ts) · [工作记录](../../src/web/works.ts) · [现有排序](../../src/web/work-list.ts)

**工作流**列出整个智能体的持续绑定。用户用同一个类型筛选器切换全部、**定时**和**事件触发**。前者标识定时器，后者标识团队工作流。有定时补偿的工作流保留工作流类型，详情列出具体触发方式。每行显示名称、所在会话、获准展示的设置人、启用／暂停／已停止、已知暂停原因、已有预算和最近一次可见运行。进入具体会话后，按会话筛选这张表。点最近运行进入全部工作。定时器和工作流各自保留原有的详情、停止入口和权限检查。

侧栏也可直接进入飞书群、私聊、GitHub、Webhook、定时和网页。Slack 的私有频道用成员资格保护频道内容。GitHub 的通知收件箱可以按收到通知的原因筛选，例如有人请求我评审。这里采用下表中的会话可见性和待办归属规则。[Slack 频道可见性](https://slack.com/help/articles/360017938993-What-is-a-channel) · [GitHub 收件箱筛选](https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters)

## 谁能看到一个会话

通过 `connectorViewer` 统一解析凭据、租户和已经验证的身份。网页会话与 Bearer 请求使用同一套规则。身份关联 #320 的阶段 A 在 `resolveViewerEntries` 中扩展身份集合。已验证关联的用户可见各个身份所能访问会话的并集。显示名、同名邮箱、请求中自填的 scope 都不能建立关联。当前智能体管理员可列出本智能体的所有地点。打开运行详情或停止时，仍由原接口判断可见字段和操作权限。[身份解析](../../src/connector-viewer.ts) · [运行接口](../../src/run-panel-route.ts)

| 所在位置 | 普通成员读取时的条件 |
| --- | --- |
| 飞书一对一、网页私聊 | 已验证身份与私聊所有者一致，同时核对身份来源和租户范围。 |
| 飞书群 | 使用该应用、该租户下的飞书身份，通过 `standsInChat` 核实当前仍在群里。无法核实时隐藏该群。 |
| GitHub 仓库或讨论串、Webhook 来源、定时器 | 根据绑定找到所属群或个人，按所属会话检查。同一仓库绑定两个群时形成两条独立的可见关系。未确定归属的来源暂不进入成员列表。 |

先检查权限，再产生名称、列表、数量和角标。每次翻页、打开详情或操作都要重查，旧游标、缓存提示及 ETag 都不能延续权限。退出飞书群后，下次读取即隐藏该群和从属来源。同群成员可以看到他人工作的可公开标题、结果和时间。标题取自私聊输入时，使用工作类型作为中性标题。原因涉及的人、停止人、凭据、发送尝试及步骤详情沿用运行面板的裁剪规则。首轮试用时，其他成员没有步骤列表；试用后另行评审仅展示操作名称的方案。[工作流可见性](../../src/brain/workflow-console.ts) · [运行面板](../../src/run-panel.ts)

## 会话目录和智能体级定时器索引

Registry 按租户保存候选地点、所属受众，以及以 `(tenant, kind, id, place)` 为键的绑定索引。现有工作流到 scope 的对应关系可复用。定时器由所属 Brain 在新建、改期、暂停、恢复和停止时同步更新。每次变更携带所有者版本号和稳定的操作 ID。Brain 在同一事务里保存变更及待同步记录，闹钟重试到 Registry 确认该版本。删除记录保留版本标记，旧更新重放时不能复活绑定。目录只留候选键和归属信息。私有标题、提示词、凭据、请求正文都留在所属 Brain，鉴权后再按页批量读取。[工作流目录](../../src/workflow-index.ts) · [Registry](../../src/registry.ts)

首次通过验证的会话活动或安装绑定负责登记地点。绑定变化同步更新受众，解绑或删除则注销地点。为个人身份、候选群成员关系和从属地点建反向索引。成员变化会使候选关系及角标失效，下次读取需重新确认。成员事件和已验证的交互可发现新地点。旧数据由 Registry 闹钟持久化游标，每轮最多处理 12 个所有者。每个所有者分页返回定时器、工作流和近期工作。记录扫描版本，重扫变更过的区间，按租户标记回填完成。运维可查看进度并安全重启游标。

## 全部工作的顺序、分页和成本

每个工作所有者发布不含正文的工作键、版本、所在地点、粗粒度状态、更新时间，以及明确需要作答的身份。通过事务和重试关闭上一版本。按租户、地点和原生工作 ID 去重。一个任务与已记录的轮次关联时，以任务行为主体，在行上保留带 scope 的运行引用。Registry 只在游标有效期内保存分页需要的旧版本和删除标记。实际可显示的标题由工作所有者按当前权限返回。

`GET works?view=all` 支持渠道、状态和可选地点筛选。沿用默认每页八条。建议每次请求最多返回 20 行、扫描 64 个候选键、核对八个不同的所有者或受众，每个地点最多四行，并发上限为四。各筛选维度使用 Registry 索引，在一个所有者内批量获取摘要。先查权限，再返回行。对底层供应方请求及 Brain 调用都设置预算，任一预算耗尽即返回较短的一页和游标。请求成本有固定上限。

先排等当前用户作答的事项，再按更新时间倒序，以地点和工作 ID 升序打破平局。首页固定索引快照版本。游标带完整性校验，绑定租户、查看者身份集合版本、筛选条件、快照和已扫描位置。某个候选行因单地点或所有者数量到限被延后时，下一页从该行开始。确认不可见的行可越过。刷新首屏可见新活动；每一页仍按当前成员资格和待办状态授权。游标 15 分钟过期，重新加载首页即可。

角标只扫描明确指向查看者已验证身份的未结决定。所属会话仍可见、决定仍开放、当前本人确实能作答，才按工作键计数。群成员、订阅者和管理员也遵循此规则。计数采用相同的单页调用预算。扫描完毕显示准确数量；已核实 100 个不同事项可显示 `100+`。预算用完且数量未核实时返回 `pending`，界面暂不显示数字。后台可分批完成。权限服务可用性未知时不显示上次的数量。缓存结果绑定成员资格和决定版本，群成员状态待核实时暂时收起角标。阅读不清除角标，作答、取消或到期由决定所有者更新。

## 读取接口与上线

网页会话使用 `/v1/web/agents/{agent}/…`，Bearer 使用 `/v1/agents/{agent}/…`。两者开放 `GET places`、`GET bindings?kind=&place=`、`GET works?view=all&channel=&status=&place=` 和 `GET works/badge`。列表统一返回 `Page<T>` 并接受不透明游标，无需筛选的参数省略。ID 在本智能体内解析。现有 `works?page=…`、工作流详情及各自的停止客户端继续使用原协议。缺少运行关联或关联不可见时返回 null。[带 scope 的运行引用](../../src/run-panel.ts) · [现有工作流 API](../../src/workflow-api.ts)

```ts
import type { RunReference, RunOutcome } from "../../src/run-panel"

type Channel = "feishu_group" | "feishu_dm" | "github" | "webhook" | "timer" | "web"
type Place = { id: string; channel: Channel; name: string }
type Person = { name: string; ref?: string }
type BindingSummary = Readonly<{
  kind: "timer" | "workflow"
  id: string
  name: string
  place: Place
  setter: Person | null
  standing: "active" | "paused" | "stopped"
  pauseReason?: string
  budget?: { dailyTokens: number; usedToday: number }
  lastRun: RunReference | null
}>
type WorkSummary = {
  id: string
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

架构和后端均批准本设计后，先对测试智能体影子建索引、回填数据。抽查索引行与原生读取，观察重放延迟、每页调用数、重复工作键、角标差异和越权行数。先启用试点读取接口，再向同一批人展示侧栏。验收覆盖私聊所有者、退群后失去访问、来源继承、身份关联、非待办对象的管理员、并发翻页和重复定时器更新。关开关时，既有路由的状态码、响应头、响应正文的字节及调用行为保持一致，新增路由仍不可用。回滚时界面和读取入口同时切回，索引采集可独立停用。定时器、工作流运行和未结决定由各自的原有流程继续处理。
