# 设计草案 · 记录一轮回复的结果

[English](reply-run-outcomes.md) · 面向 `github-integration` 的评审稿。打开回复详情，应当能回答三个问题：请求做到哪一步、哪条消息到达了渠道、谁在什么时候叫停。一轮从一次输入或触发开始，可以包含多次执行尝试、多件工作和多条回复。[回复详情 §3–§6](https://github.com/gxcsoccer/always-on-agents/blob/1c39d0b16e188ae1108ce128031867b38cbb01d2/docs/design/reply-trace.zh-CN.md) · [记录协议 RFC #323](https://github.com/gxcsoccer/always-on-agents/issues/323)

## 1. 记录单位

控制台与飞书单页通过同一个鉴权读取入口读取唯一的逻辑运行记录 `turn_runs`。必填字段为带作用域的 `turn_id`、`outcome`、`reason_code`、`revision` 和 `decided_at`。原因的对象可选，只能是不透明的人员、授权或工作流引用。有权查看同一轮的人看到同一个结果枚举。原因对象按现有查看规则单独裁剪，授权或成员资格变化后重新核验。原因码采用所有有权查看该轮的人均可见的固定用词。两个读端都不从发件箱、任务、续办请求或 span 即席推算运行结果。保留调度器恢复执行所用的 `runs.status`。接收输入、创建子工作和出站时记录明确的因果关联。每次投递还保留自己的结果。例如接单消息可以已送达，整轮仍在执行。执行失败通知也有自己的回执，原来的失败原因仍然可见。

每条接纳的聊天输入、每次定时触发（定时器加原到期时间）均由 Brain 插入一行 `turn_runs`。在执行前被拒的交办以及未唤醒模型的探针也有这一行。实际执行的 `runs` 引用它。工作流绑定所属对象为每个接纳的来源事件创建相同的逻辑运行记录，安静结束也保留。封批时选一个主轮次承载批次，其余成员各自的记录写 `merged` 并指向主轮次。重送沿用原触发和原记录。这些路径无需伪造调度器的执行行。定时触发由实际工作结果结算。只在可信交办判断确实拒绝时写拒绝原因，部分完成则取自类型化分项结果和解释缺口的回复。一般工具筛选不写这两种标记。

同一对象在原状态转换的事务中按修订号或租约写结果。跨 Durable Object 时，来源在同一事务中保存已确定、待送达的类型化转换，用稳定的来源键和单调递增的版本重试。轮次所属对象只在唯一的运行行应用一次转换，两个读端在此之前都看到上一次已提交的结果。重复入站返回原记录，迟到回执更新原投递，等待恢复后另开一条有因果链接的 trace。已停止的轮次保持封闭。待同步的决定可以重送，无需读端重建。执行、授权和发送仍由其原有记录决定。GitHub 的检查把生命周期和最终结论分开。OpenTelemetry 的 span 记录时间和技术状态，产品原因可另存为类型化字段。[GitHub 检查运行](https://docs.github.com/en/rest/checks/runs#create-a-check-run) · [OpenTelemetry span 状态](https://opentelemetry.io/docs/specs/otel/trace/api/#set-status)

## 2. 现有二十个面板词与新增的静默结果

下表定义每条运行记录保存的唯一结果枚举。被选中的回复另附其所属投递尝试的原生回执，回执不替代整轮结果。工作结束后，由所属对象依据已关联的最终发送决定提交整轮结果。多项请求保留每项的结果。中途回执、原文过期或可选遥测缺失都不覆盖工作的结论。

| 枚举值 | 面板用词 | 有记录的首版 | 在哪一步、由谁记录 |
| --- | --- | --- | --- |
| `deciding` | 判断中 | — | Brain 接纳输入并开始判断，记 `input_admitted`。 |
| `executing` | 执行中 | v1 | 执行方接受交办，记 `task_accepted`，或确认子任务已运行。 |
| `queued` | 排队中 | — | 收件箱或工作流队列接纳输入，但前一轮仍占用绑定，记 `binding_busy`。 |
| `waiting_confirmation` | 等某人确认 | v1 | 请求所属对象保存待答问题和已向合资格者提问的证据。 |
| `waiting_grant` | 等某人授权 | v1 | 续办请求记录已展示的授权请求、代次和期限。 |
| `delivered` | 已送达 | v1 | 发件箱或工作流投递方取得渠道接受这条回复的证据。 |
| `answered` | 已答复 | — | 清理程序已移除正文，仍有相互关联的接收和最终答复送达记录（§4）。 |
| `delivery_unconfirmed` | 送达未确认 | v1 | 已尝试发送，渠道是否接收仍不确定，按原投递键核对。 |
| `partial` | 部分完成 | — | 一部分工作有完成证据，另一部分有明确的条件缺口，回复已说明该缺口。结果引用三份依据。 |
| `paused` | 已暂停 | — | 预算不足时在预扣处停下，或授权撤回后工作流所属对象挂起该代次。保存断点和原因，恢复前复核权限、相关性和预算。 |
| `expired` | 已过期 | v1 | 等待所属对象确认问题仍开放，并在期限竞争中提交过期，记 `wait_deadline`。 |
| `unknown` | 状态未知 | v1 | 来源证据缺失或互相矛盾，记 `missing_evidence` 或 `conflicting_evidence`。仅缺执行端进度不触发此状态。 |
| `no_reply` | 没有回复 | — | 聊天运行器结束了一个应答请求，没有结果、待接续工作、等待或出站。 |
| `execution_error` | 执行出错 | v1 | 运行器或执行端完成重试处理后记录终局环境错误。 |
| `send_failed` | 发送失败 | v1 | 渠道明确永久拒绝选中的发送。此前结果不确定的尝试仍可单独查看。 |
| `incomplete` | 没有完成 | — | 定时触发或工作流批次结束时仍有必需工作未完成，如 `step_limit`。定时器自身的 `done` 只证明已触发。 |
| `ineligible` | 按规则没有交办 | — | 准入规则拒绝已核实发起人的**具体交办请求**。仅因工具未提供，或用户只问了读操作，均无法得出此结论。 |
| `no_change` | 没有变化 | — | 探针在增加跳过计数的同一事务中，为未唤醒模型的本次触发写 `fingerprint_unchanged`。 |
| `nothing_to_report` | 无需汇报 | — | 调度器在释放当前批次租约前，提交模型明确的结构化静默决定（`explicit_quiet`）。 |
| `stopped` | 已停止 | — | 运行所属对象接受合资格者的停止请求，阻止后续执行（§3）。 |
| `merged` | 已合并 | — | 封批时保存每个被并入轮次与主轮次的关联。提供方重送同一输入沿用原记录。 |

**安静结束。** 指纹未变而跳过模型记 `no_change / fingerprint_unchanged`。模型已运行、明确选择不汇报且无待完成的必需工作时，记独立枚举 `nothing_to_report`。面板用词已定为「无需汇报」，说明为「工作流已处理这次事件，没有向群里发消息。」结构化决定本身足以确定状态。只有确实采集到固定的静默原因才显示原因；采集细分原因涉及技能和调度器，放到首批九个状态之后。步数耗尽且有事未做完记 `incomplete / step_limit`，结束原因缺失或模糊记 `unknown / missing_evidence`。独立动作保留各自的回执。

### 允许的状态转换

新建时由作出决定的所属对象按上表写入有证据的初态及原因。此后只允许下表的变更，并在当前修订上核实条件。保持同一开放状态时，已证实的新等待、任务或断点可以更新原因和修订。重送同一个决定不增加修订号。

| 原状态 | 可以转到哪里，需要什么证据 |
| --- | --- |
| `queued` | 认领后到 `deciding`，并入主轮次后到 `merged`，有暂停记录到 `paused`。 |
| `deciding`、`executing` | 按实际交办或回报在两者间转换。已展示提问可以转 `waiting_confirmation` 或 `waiting_grant`。预算或授权断点可以转 `paused`。依据上表各自的事实可以结算为 `delivered`、`delivery_unconfirmed`、`send_failed`、`partial`、`execution_error`、`incomplete`、`no_reply`、`ineligible`、`no_change` 或 `nothing_to_report`。 |
| 两种 `waiting_*` | 同代次收到有效答复或取得授权后到 `deciding`，超时先提交到 `expired`，确认挂起到 `paused`。 |
| `paused` | 重新核验额度、授权、代次后只恢复原来记录的开放断点。 |
| 任一开放状态 | 有权停止且先提交则到 `stopped`，核对证据明确失败可到 `unknown`。 |
| `delivery_unconfirmed` | **同一次最终投递**有接受证据后到 `delivered`，全部不确定的尝试均被明确否认后才可到 `send_failed`。整轮停止后，迟到回执仍可结算该次投递。 |
| `unknown` | 只依据同一轮、同一次尝试的新权威证据纠正为相应结果。叫停须先确认该轮仍开放。 |
| `delivered` | 仅在正文确已清除且保留了合资格的事件凭据时到 `answered`。 |
| 终态 | `answered`、`partial`、`expired`、`execution_error`、`send_failed`、`no_reply`、`incomplete`、`ineligible`、`no_change`、`nothing_to_report`、`stopped`、`merged` 不再变更。终结后再次尝试另开关联轮次。 |

逐条测试允许的转换及缺少所需证据的情形，枚举并拒绝其余所有状态对。覆盖到期与确认、停止与认领、迟到回执与停止、清理与投递的竞争，以及重启后的重复和乱序版本。同一轮在隐藏原因对象或整步详情后，所有有权查看的人仍看到同一已提交结果。

## 3. 步骤与停止

本项实现在 `github-integration` 上新增 RFC #323 的最小 `spans` 表，详情面板和链路画布共用这一份持久步骤记录。所属作用域内以 W3C 格式的 `(trace_id, span_id)` 为主键，父引用限同一 trace，跨 trace 的因果关系放在 `links`。保存 `turn_id`、会话以及可选的工作、入站和出站引用、`name`、`kind`、`operation`、对应四站的 `stage`、`status`、可选的 `error_type`、安全属性、`started_at` 和可空的 `duration_ms`。按 `(turn_id, started_at)` 建时间索引，用所属对象的操作和尝试键唯一约束重放。只保存不透明引用与可披露的计数。span 随来源事件较短的期限或删除要求清除（§4），收发凭据的延长保留不延长引用已清正文的步骤。在实际调用边界记 `started_at`，尝试结束后记录耗时，由起点和耗时得到 `ended_at`，未结束则为空。每次尝试按持久调用键和尝试号幂等关联一个 span。重启沿用原键，缺结束标记时保留未知。转录 `items`、操作和审计记录按需引用 span。span 可存类型化对象引用，包括仓库引用、对象类别、PR 或 issue 编号及可选的标题引用。读端按查看人解析；具体名、编号、标题和计数逐项核验后才入步骤标题或摘要。例如有权者看到「读 acme/click 的 PR #482」，仅允许显示操作时写「读取 PR」，步骤本身也不可披露时则整步省略。用声明的操作名、枚举原因和可披露的字段生成一句摘要。这样重放时文案一致，也无需保存模型原话或私有资源名。先核验来源与受众，再展示步骤、计数或输出链接。跨 trace 用 link 关联，等人时结束提问 span。

停止须指定当前作用域、确切轮次和预期版本。面板的停止按钮与停止接口共用 `mayStopTurn`。租户当前 `connector_admins` 名单内的 agent 管理员可以停止任意类型的轮次，包括自己未加入的会话。其他调用人须仍是会话成员，并且对合并轮次的每个输入都有权限。聊天和定时输入要求核实为原发起人，工作流触发的轮次要求对该工作流当时的版本有控制权。只有 agent 管理员可以停止普通 webhook 事件轮次。停止一次工作流运行后，工作流定义仍然有效。提交时再次鉴权，重复请求也要鉴权。按版本比较并更新，一次落库首位停止者的不透明主体引用、时间、原因、幂等键，递增执行代次，关闭新的派发，并保留待取消或核对的工作。重复点击返回同一结果，已结束则返回实际结果，旧请求不能叫停后继轮次。停止者详情按权限展示。

排队中的工作取消派发。进行中的读取或模型调用尽量中止，晚到的输出按代次丢弃，已用额度照常结算。每次调用新工具、交办、认领写入和发送前都检查代次。取消所属的排队任务，已被执行端接单的任务通过原任务所属对象请求取消，直到收到证据才确认子任务已停。已认领的写入和发送保留原回执与读回路径。停止不会重发或撤回已经认领的动作。恢复等待、闹钟重试和晚到的子任务回调都须遵守停止标记。其他轮次和以后到期的定时触发各自运行。

**面板读取契约。** 两个读端读取同一个版本。`RunOutcome` 即 §2 的枚举，`ReasonCode` 来自决定方的固定原因，`DeliveryReceipt` 引用该尝试的原生回执。时间为 Unix 毫秒。原因对象缺失或裁剪均返回 null。根 span 尚未采集时 `root_trace_id` 为空。先对投递、尝试、步骤和引用鉴权，之后再分页或计数。 首版九个写入点和读取路径先落地，尚未采集 span 时正常返回 `steps: []`。`not_reached` 只列所属对象能证明确实未到的站；缺 span 或受权限裁剪不表示没走到。`can.stop` 来自同一停止策略，开放主体链接和证据标签都须逐项鉴权。若只能展示操作标题，返回 `detail_hidden: true` 且证据列表为空。

```ts
type Stage = "inbound" | "assistant" | "executor" | "receipt"

type PanelResponse = {
  turn_id: string
  outcome: RunOutcome
  reason_code: ReasonCode
  subject: { kind: "person" | "authorization" | "workflow"; label: string; ref?: string } | null
  started_at: number | null
  decided_at: number
  not_reached: Stage[]
  can: { stop: boolean }
  revision: number
  root_trace_id: string | null
  deliveries: Array<{
    outbound_ref: string
    receipt: DeliveryReceipt | null
    attempts: Array<{ attempt_ref: string; receipt: DeliveryReceipt | null }>
  }>
  steps: Array<{
    trace_id: string
    span_id: string
    stage: Stage
    state: "done" | "active" | "problem"
    duration_ms: number | null
    detail_hidden: boolean
    evidence: Array<{ kind: "repository" | "count" | "output"; label: string; ref?: string }>
    title: string
    summary: string | null
    started_at: number
    ended_at: number | null
    output_ref?: string
  }>
}
```

**例子 · 聊天 → 任务 → 送达。** 以下始终是同一行运行记录，例中的可选原因对象为空。

| 时点 | 写入的 `turn_runs.outcome / reason_code` | 步骤证据 |
| --- | --- | --- |
| 接收聊天输入 | `deciding / input_admitted`，版本 1 | trace A 记录渠道接收和助手的模型判断。 |
| 执行端接单 | `executing / task_accepted`，版本 2 | A 记录交办，trace B 链接到交办并开始执行。 |
| 收到回报，发出最终答复 | 渠道作出投递决定前仍为版本 2。 | B 结束。trace C 链接 B 和 A，记录处理回报和尝试发送。 |
| 渠道接受最终答复 | `delivered / channel_accepted`，版本 3 | 回执指向该次发送。迟到的回执另开短 trace，链接原发送 span。 |

## 4. 保留、过期与实施

- **两道清理边界。** 沿用工作记录和正文的 30 天边界。删除终态运行和发件箱明细前，先把已证实的收发关系压缩为无正文的事件凭据。只留作用域内的关联键、事件时间、渠道结论、正文清理标记和当前鉴权必需的不透明引用。按所关联、用于证明这次收发的全部事件记录中最早的到期时间或删除要求清除。Brain 当前为去重保留无正文入站身份 365 天，出站终态记录随工作明细在 30 天清理。现有规则没有单独授予新的出站凭据 365 天。若要新增能证明最终发送的长留事件及期限，须由所有者决定。在所有者决定出站凭据期限前不写 `answered`，保留期调整后续单独交付。[现有清理规则](../../src/brain/agent.ts) · [事件保留决定 §6.7](https://github.com/gxcsoccer/always-on-agents/blob/1c39d0b16e188ae1108ce128031867b38cbb01d2/docs/design/reply-trace.zh-CN.md#67-保留和采样)凭据里不留明文目的地、姓名、资源引用、步骤摘要或链接。详细 span 依 RFC #323 随其来源证据过期；读取详情时不能从转录副本取回过期正文。清理事务里，只有能配对且渠道已接受的最终答复，在正文确已清除后才把同一条运行记录从 `delivered` 改成 `answered`。这条精简的运行记录保留到第二道边界。因隐私裁剪或送达未确认仍按原结果。第二道边界清除凭据和因果关联。进行中的结算及原有去重规则继续有效。
- **操作审批过期。** `Requests.resume` 的两条超时路径共用一个带状态检查的转换。同一事务记过期和唯一通知意图，目的地为原先获准的对话。投递时复核路由和披露资格，当前无权送达则记录抑制原因。审批先成功就不再过期。发送回执丢失只核对原尝试，多次闹钟至多有一条逻辑通知。通知不能恢复或批准操作。
- **迁移和开关。** 新增可空引用及结果、span 存储，旧写入者可忽略。分批、可重放地迁移，只有原回执、等待或失败记录能证明结论和归属时才补写。缺失的步骤时间、停止者和输入输出配对留空。单凭 `done` 或累计跳过次数不补结果。采用独立于工作流派发的 `RUN_OUTCOMES=off|record`，未设置等于 `off`。只有 `record` 启用运行和步骤记录、受理停止、审批过期通知及收发凭据的延长保留。用同一批聊天、触发、停止、过期及清理样例回放旧版本，以及迁移后未设置和显式 `off` 的版本。比对工具、提示、派发、闹钟、发送、清理和模型用量，同时断言新增的采集行、接受的停止和过期通知意图均为零。运行中关开关后，已接受的停止和待结算工作按原键收尾。等受停止标记约束的工作全部静止后才能回滚旧二进制。
- **可选的执行端上报。** span 可携带带版本的可空字段：通过数、总数、进度和带作用域的输出引用。校验单位、范围和来源，打开输出时重新鉴权。未上报则留空。上报进度不决定运行终态或证明外部写入。

**实施顺序与验收。** 先在开关控制下落地表中标记 v1 的九个决定写入方、最小 span 表和共用读取契约。随后补齐其余可证明的状态写入点（含独立的静默状态）和有归属的停止，再做保留与审批过期通知，最后才接执行端可选证据。每个写入点上线之前保留缺证据的事实。覆盖全部枚举、主动静默与步数耗尽、定时已触发但任务失败、归并与重送、授权撤销、接单消息已送达但工作仍在执行，以及停止边界两侧的崩溃重试。随后验证两道清理边界、提前删除、成员失去资格，以及审批与超时的两种先后顺序。对比旧库和迁移后关开关的样例，包括发送数和模型调用数。执行端证据字段排最后。本 PR 只提交设计供评审。[Brain 运行器](../../src/brain/runner.ts) · [工作流派发](../../src/brain/workflow-dispatch.ts) · [续办请求](../../src/brain/requests.ts) · [过期清理](../../src/brain/agent.ts)
