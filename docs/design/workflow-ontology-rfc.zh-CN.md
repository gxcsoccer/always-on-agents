# RFC · 本体驱动工作流架构与第一期垂直切片落地方案

[English](workflow-ontology-rfc.md) · 架构提案与实施计划 · 承接 [团队工作流](team-workflows.zh-CN.md)、[连接器声明层](connector-manifest.zh-CN.md) 与 [个人跨入口身份](person-identity.zh-CN.md)

本文聚焦 `always-on-agents` 主仓库的工程架构演进、本地原型探索基线、已拍板的五项产品与安全边界决策（见 §4），以及第一期最小垂直切片的逐模块落地方案。

---

## 1. 背景与定位：从固定 Playbook 演进到本体驱动工作流

当前 `always-on-agents` 已经打下了扎实的工作流运行地基：

- **声明与权限基座**：`src/connectors/declarations`、`src/connector-policy.ts` 与 `src/connectors/github/bundle.ts` 已实现带 `digest` 锚定的 `DeclarationRef`、三档风险分级（`read` / `lowWrite` / `proposeHighWrite`），以及 `freeze → recheck → send → readback` 高风险操作闭环。
- **持久化派发与治理**：`src/brain/workflow-dispatch.ts`、`workflow-queue.ts`、`workflow-budget.ts`、`workflow-effect-receipts.ts`、`workflow-grant-impact.ts` 与 `src/workflow-events.ts` 已具备事件归并、回声防环（`hops`）、每日 Token 预算、幂等回执与撤权自动暂停。
- **跨入口身份锚点**：`src/person-identity.ts` 与 `src/person-links/store.ts` 已建立只能经由本人 OAuth / 私聊口令验证的 `person_links`（Web ↔ 飞书），`src/workers/sandbox/outbound.ts` 已对 GitHub 流量实施零信任代理。

但在走向**多渠道泛化、任意外部 MCP/插件接入、复杂自定义编排与持续自我进化**时，现行实现存在 5 个结构性缺口：

| 维度 | 现行实现 | 目标架构（本 RFC） |
| --- | --- | --- |
| **工作流抽象** | `workflow-definition.ts` 固定 4 类 `PlaybookClass` + 单段 Markdown 指令 | 内部规范工作流 IR（0-Token 信号过滤 + 默认纯 Agentic 决策核 + 审批边界）+ 原子 `IRPatch[]`（**向后兼容旧 `PlaybookClass`**；仅用户明确要求“零 AI 固定同步”时启用单步直跑） |
| **能力与对象目录** | `Catalog` 仅覆盖静态随包声明（GitHub），无统一工作区对象图与外部 MCP 投影 | 3 层通用 `WorkspaceOntology` Projector（原生声明 + 智能分级风控 MCP + 裸 Webhook / 轮询桥接）+ 两阶段命名空间 BM25 检索 |
| **跨渠道运维关系冷启动** | 无泛化对象关系图（如仓库 ↔ 负责团队/群/工单库） | 纯只读、零渠道硬编码的 **Agentic Ontology Linker**（**仅限 6 类非身份运维关系**；跨渠道个人身份 `same_person` 严格只读 `person_links`，禁止模型推断） |
| **编排与多 Harness 扩展** | 仅支持内置聊天编排，Console 工作流页以只读/叫停为主 | **傻瓜化对话优先体验**（默认大白话与人话预览，节点画布仅作可选高级视图/插件）+ **标准通用 Extension Kit**（标准 MCP Server + 开放 Agent Skills），平权对接 Pi / Claude Code / Codex / AGY / 豆包工作 |
| **安全执行与自进化** | `Dockerfile` 锁在 `pi@0.87.1`，`Outbound` 仅代理 GitHub；无自动化回归进化闭环 | 分期升级 Pi `1.x` + 泛化 **Scoped Ephemeral MCP Gateway**；建立 4 级风险分层自进化飞轮（Tier-4 宪法不可自改） |

---

## 2. 本地原型探索基线（非主仓库 CI 验收证据）

> **可复核性与统计口径说明**：下表数据全部来自基于主仓提交 `c1d4c6c0` 之上、尚未提交至 Git 的本地原型目录 `spike/workflow-ontology/`（复现命令、退出码与真/模拟服务清单见 **§6 附录**）。以下数字仅用于验证架构可行性与暴露缺陷，**不能直接等同于主仓库 CI 通过**；尤其 Linker 冒烟测试样本量极小（仅 4 个工作区 / 11 条目标边），**不具备设立生产门槛（如精确率 `>= 95%`）的统计显著性**，Phase 1 进入生产门禁前须扩展至 `>= 100` 条标注样本并计算置信区间。

| 探索维度 | 样本规模与外部依赖（实/模拟说明） | 本地实测结果（`c1d4c6c0` 基线） | 暴露的真实问题与架构启示 |
| --- | --- | --- | --- |
| **通用 Projector 与编译泛化集** | 9 类模拟/真实结构异构资产 + 60 噪声工具；18 个编译用例（12 Dev + 6 Holdout），`RUNS=1`，真实 `gpt-6.2-sol` | Stage 1 投影 **7/7 PASS**；Stage 2 编排 **17/18**（Holdout 6/6），0 幻觉 | 暴露 `D03` 偶发悬空终态 Gate，直接催生 L1 `DANGLING_TERMINAL_GATE` 确定性校验 |
| **1,230 真实工具规模压测** | 本地只读读取 Pi Lab 42 个公开 MCP Server 定义（1,230 工具，原始 Schema ~359k tokens）；4 个跨平台编排用例，真实 `gpt-6.2-sol` | 0-Token 投影 **23.7 ms**；SHA-256 Digest 锚定 **100%**；Rug-Pull **3/3 自动重锁**；命名空间 BM25 Recall@24 **61.1% → 97.2%**（2.64 ms）；4/4 编译 PASS（输入省 98.8%） | 42.3% 公开 MCP 自报 `readOnlyHint=true`、27.4% 缺 `annotations`——既不能轻信自报注解，也不应一刀切全部人工审批，催生 §3.1 智能分级风控 |
| **标准通用 Extension Kit 互通** | 双传输标准 MCP `2025-11-25` + 开放 `SKILL.md`；Stdio / HTTP + 真实 **Codex CLI 0.174.0**（本机 Claude Code OAuth 过期未测） | Stdio L1/L2 与 Fail-Closed **5/5 PASS**；HTTP 1,242 动作 **PASS**；外部 Codex CLI 0 定制代码跑通并导出有效 `definitionDigest` | Codex 对 `readOnlyHint: false` 的草稿工具默认拦审批，提示草稿写与外部真实写须在协议/配置层解耦 |
| **Agentic Linker 冒烟测试** | 4 个冷启动/漂移模拟工作区（共 11 条待召回关系，含公网 Issue 注入陷阱与同名消歧）；真实 `gpt-6.2-sol` | 冒烟表现：高置信命中 **11/11**、召回 **10/11**（W1 主动把行为推断的群改为向人提问）、W3 0 盲猜、抗注入 **0 渗入**、平均 3.5 步 | **样本量仅 11 条，仅证明链路可行，无统计显著性**；且原型中曾允许推断 `same_person`，本 RFC 已按身份规则正式禁止 |
| **受控自进化与运行态冒烟** | 21 条本地 Demo 操作日志 + `D03` 失败记录 + 真实本地 Rystic GitHub Twin；24 路成对评测（`REPS=2`，真实 `gpt-6.2-sol`） | Tier-4 宪法护栏 **3/3 拦截对抗提权**；候选组 **12/12**（Token +1.7%），但基线组亦 12/12（饱和对照）；Rystic 合并 Readback 与并发 `409` 防护通过 | 证明偶发抖动在 `REPS=2` 下极易饱和；结构错误必须写进 L1 确定性代码，语义进化须更高样本量与重复次数 |

---

## 3. 目标架构设计（5 大核心子系统）

```mermaid
flowchart TD
  subgraph Sources["异构接入源"]
    S1["原生 Connector 声明\n(GitHub / Feishu / ...)"]
    S2["标准 MCP Server\n(stdio / Streamable HTTP)"]
    S3["裸 Webhook / 增量轮询\n& 开放 SKILL.md"]
  end

  subgraph Ontology["1. 统一本体层 (src/ontology)"]
    P1["Layer 1 确定性投影与智能分级风控\n凭据边界 + 自动分诊 + auto 参数门卫 + Digest 防 Rug-Pull"]
    P2["Layer 2 Digest 缓存软语义\n(严禁触碰安全硬事实)"]
    P3["Layer 3 两阶段命名空间 BM25 检索"]
    L1["Agentic Ontology Linker\n(纯只读 · 仅 6 类运维关系 · 严禁推断 same_person)"]
    ID["已验证身份源\nperson_links (OAuth / 私聊挑战 · 唯一 same_person 来源)"]
  end

  subgraph Authoring["2. 编排与标准扩展层"]
    A1["对话优先编排与人话预览\n(4 节点画布仅作可选高级视图/插件)"]
    A2["标准 Extension Kit\n(workflow-ontology-mcp + SKILL.md)\nPi / Claude / Codex / AGY / 豆包工作"]
    V1["确定性 L1 校验 + L2 试跑/Readback\n+ L3 语义漂移审计 + L4 诚实停机"]
  end

  subgraph Runtime["3. Always-On 运行与安全边界"]
    R1["WorkflowIR 桥接现有\nWorkflowDispatcher / Queue / Budget / Receipts"]
    R2["Scoped Ephemeral MCP Gateway (Phase 2)\n(按 IR 白名单 + Digest 校验 + 审批挂起 + Readback)"]
  end

  subgraph Evolve["4. 受控自进化飞轮"]
    E1["线上反馈 & Trace 采集\n(自然确认 / 纠偏 / 失败 / 漂移)"]
    E2["Tier-1 自动回归集 + Tier-3 离线成对评测\n(Tier-4 宪法护栏硬锁定不可放权)"]
  end

  S1 --> P1
  S2 --> P1
  S3 --> P1
  P1 --> P2 --> P3
  P1 <--> L1
  ID --> P1
  P3 --> A1
  P3 --> A2
  A1 --> V1
  A2 --> V1
  V1 --> R1 --> R2
  R1 --> E1 --> E2
  E2 -. "经评测门禁 + 人类审批升级" .-> Authoring
  E2 -. "stale 标定触发 JIT 重查" .-> L1
```

### 3.1 统一 3 层 Workspace Ontology Projector 与三源触发层

1. **Layer 1 · 确定性硬事实投影（0 Token，不可被模型改写）**：
   - 统一 4 类原语：`Object`（含可见受众与安装权限/事件体检缺口）、`Signal`（含 0-Token `filterFields` 与 `payloadFields`）、`Action`（严格复用主仓 `src/connector-policy.ts:47` 的三档分级 `read` / `lowWrite` / `proposeHighWrite`）、`Skill`（纯经验规范，**永不授予工具权限**）。
   - **外部 MCP 智能分级风控（替代一刀切 `proposeHighWrite`，兼顾免打扰与安全底线）**：
     - **凭据边界兜底优先**：拿只读 OAuth Scope 或只读数据库账号的工具，由物理凭据直接保底，自动归 `read`；
     - **安装期来源分层 + 自动安全分诊**：不轻信服务端自报 `readOnlyHint`，而由静态 Schema/注入扫描与分类器交叉分诊——官方认证/企业自建源的干净只读工具自动归 `read`、低风险写归 `lowWrite`、破坏性/不可逆/含异常外发参数的锁定 `proposeHighWrite`；陌生第三方源自动标红可疑木马项并合并成**一句话安装摘要**，由人一次自然回复完成全部锚定；
     - **调用期参数级智能门卫**：灰色工具复用 `src/connector-policy.ts:61-70` 既有的 `mode: "auto"`，结合当次真实入参实时判断 `waive` 放行或 `human` 挂起；
     - **渐进信任 + 不可妥协的 Rug-Pull 重锁**：非破坏性写工具在连续多次获自然批准后，助手可主动提议绑定当前版本升级免批；所有放行规则强制锚定 `SHA-256(name + description + inputSchema)`，一旦上游偷偷篡改描述或参数立即确定性重锁 `proposeHighWrite` 并告警。
   - **三源 Trigger 统一抽象**：除原生 Webhook（如 GitHub）和定时调度外，支持裸 Webhook 样本零 Manifest 字段推断，并在 Phase 2 补充只读 MCP 增量轮询桥接器（Delta Poller），补齐公开 MCP 缺乏推送事件的短板。
2. **Layer 2 · 安装期软语义增强（按内容 Digest 缓存）**：
   - 将晦涩英文工具名与无 frontmatter 的 `SKILL.md` 整理为清晰摘要与 `appliesTo`，严格隔离安全硬事实（`tier / digest / audience / inputParams` 只读不可变）。
3. **Layer 3 · 两阶段命名空间感知 BM25 检索**：
   - 面对百级/千级工具工作区，先按查询路由命名空间并分配公平配额（防止大服务饿死小服务），再做 BM25 Top-24 截断，将编译输入稳定控制在 4k–6k tokens。

### 3.2 内部工作流 IR 与 4 层正交自检

- **内部 IR 与 `definitionDigest`**：底层以结构化 IR 表达 0-Token 信号过滤、默认纯 Agentic 决策核与审批边界（仅用户显式要求“零 AI 固定同步”时支持单步确定性 `Action` 直跑），通过原子 `IRPatch[]` 修改；`definitionDigest` 仅哈希语义字段，用于绑定预览、审批确认与回滚锚点。
- **4 层正交自检闭环**：
  - **L1 确定性校验（0 Token，Fail-Closed）**：校验 `UNKNOWN_ONTOLOGY_REF`（0 幻觉）、`MISSING_ACTION_PARAM` / `BROKEN_PARAM_REF`、`DANGLING_TERMINAL_GATE`（审批闸门必须连接下游可执行操作）；**不设一刀切的静态跨密级硬拦**，跨受众投递完全沿用 `team-workflows §5` 与 `github-review-source.ts` 既有的 `disclosure proof` 披露校验（本人有权读并以本人名义发起的写入不额外设障）。未清零 L1 错误禁止导出与启用。
  - **L2 试跑与 Readback 实证**：编排期验证 0-Token 过滤命中；运行期延续 `github-integration §27` 纪律，外部写入必须 Readback 核验状态与并发版本（如 `head_sha`）。
  - **L3 隔离上下文语义漂移审计**：结构变更后由独立上下文检查目标描述与挂载工具是否漂移。
  - **L4 有界重试与诚实停机**：超预算、低置信度或遭遇 Rug-Pull 时，禁止硬编，升级人类或明确报告缺口停机。

### 3.3 身份边界铁律 + 泛化 Agentic Ontology Linker（仅非身份关系）

- **不可违背的身份边界（严格对齐 `docs/design/person-identity.zh-CN.md`）**：
  - **跨渠道个人身份（`same_person`，如 Web ↔ 飞书 ↔ GitHub 账号归属同一人）只能来自已核实的 `person_links`（本人 OAuth 或私聊口令挑战证明）**。
  - **模型和 Agentic Linker 永远不能提议、猜测、缓存或写入 `same_person` 边**，也不得凭邮箱、昵称或同群共现建立个人身份关联。缺少 `same_person` 映射时，系统只能诚实报告缺口并引导本人走既有身份关联流程。
- **Agentic Linker 负责的 6 类非身份运维关系**：
  - 仅覆盖对象/团队/服务级运维拓扑：`owns`（仓库/服务归属）、`reports_to_channel`（默认协作/汇报群）、`tracks_issues_in`（工单追踪库）、`monitors_service`（监控项目归属）、`documented_in`（运维手册/目录页）、`member_of`（团队/群归属）。
  - 每条边携带 `confidence`、`status (verified | proposed | rejected | stale)`、`evidence[] (toolCallId + trustLevel + quote)`、`lastVerifiedAt` 与 `contradictionCount`。
- **3 时机纯只读调查与 3 条防污染守卫**：
  - 3 时机：接入期轻量探针、编排/运行期按需 JIT 调研（`maxSteps <= 6`）、日常互动被动沉淀与反证标旧（连续 2 次人工改派或投递失败自动标 `stale` 触发重查）。
  - 3 守卫：① 物理只读工具集；② 确定性 L1 证据校验（`toolCallId` 真实执行 + 原文摘录接地）；③ 信任源隔离（公网 Issue / 外部群标记为 `untrusted_external`，**单凭外部源绝不能建立任何边**）。
- **统计严谨的评价体系**：
  - 离线评测聚焦 6 个维度（高置信精确率、关键边召回率、歧义诚实弃权率、证据接地与抗注入率、步数与成本、漂移自愈率），**须在 Phase 1 补齐 `>= 100` 条标注样本库后再设定有统计意义的发布门槛**（用 Wilson 置信区间下界而非小样本点估计）；
  - 在线闭环持续跟踪 `accepted_as_is`、人工改派率（`human_override`）与失效触发 `stale` 自愈率。

### 3.4 标准通用 Harness 扩展协议与运行期网关

- **标准扩展协议（零私门）**：通过标准 MCP Server（`workflow-ontology-mcp`）与开放 Agent Skills（`workflow-architect/SKILL.md`、`ontology-linker/SKILL.md`）平权对接 Pi、Claude Code、Codex、AGY 与豆包工作。草稿态变更工具与真实外部写工具在协议注解与权限配置上明确隔离。
- **运行期 Scoped Ephemeral MCP Gateway 与 Pi 升级（Phase 2）**：将 `src/workers/sandbox/outbound.ts` 的零信任代理抽象为通用 MCP JSON-RPC 网关（按单次运行的 `AgentExecutionBundle` 签发临时白名单端点、校验 Digest、对 `proposeHighWrite` 挂起审批并执行 Readback）；同步评估将 `Dockerfile` 中的 `@earendil-works/pi-coding-agent@0.87.1` 升级至 `pi 1.x`（引入原生 `mcp.json`、`exposure: codemode/deferred`、`tool_search`）并与 `pi-durable` 对齐持久化契约。

### 3.5 4 级风险分层自进化飞轮

| 层级 | 进化对象 | 自动化程度 | 门禁与约束 |
| --- | --- | --- | --- |
| **Tier 1** | 离线回归用例集（`eval/`） | 全自动（零生产风险） | 线上失败、人工否决、注入拦截自动脱敏入库 |
| **Tier 2** | Ontology 软语义、检索同义词、6 类非身份运维边候选 | 半自动 | 禁止改写 `tier / digest / audience / inputParams` 硬事实；**严禁触碰 `same_person`** |
| **Tier 3** | `SKILL.md`、`Agent.goal`、Trigger 过滤规则 | 离线提案 + 人类审批 Diff | 须通过成对 Lift 评测（`baseline` vs `candidate` 交替顺序、`REPS >= 5`、非饱和对照、回归 0 退化、安全 100%、Token 增幅 `<= 25%`），绑定新 `definitionDigest` 可回滚 |
| **Tier 4** | 风险分级、审批闸门、`person_links` 身份边界、L1 校验器、评测裁判 | **绝对禁止自进化** | 确定性宪法护栏物理阻断任何自我放权或削弱校验的提案 |

---

## 4. 所有者已拍板决策（Settled · 2026-12-10）

以下 5 项产品与安全边界已由所有者于 2026-12-10 明确拍板，作为实现与验收的硬约束：

| 决策项 | 采用方案（已定） | 对 Phase 1 实现的具体约束 |
| --- | --- | --- |
| **D1 · 关系歧义与推断确认方式** | **已定：自然回复优先，不堆确认卡片。** 聊天里不弹额外按钮或确认卡片；遇到歧义由模型用一句自然语言提问，推断出的 6 类非身份关系随预览正文展示，设置人自然回复「同意」一并确认。 | `workflow-chat.ts` 与聊天消息中不新增确认卡片；Console 网页端仅作为可选快捷交互，不构成强制按钮门禁。 |
| **D2 · 跨受众写入策略** | **已定：沿用既有披露证明，不设一刀切静态硬拦。** 去掉静态 `PRIVATE_TO_EXTERNAL_LEAK` 硬拦，完全沿用 `team-workflows §5` 与 `github-review-source.ts` 既有的 `disclosure proof`；本人有权读取并以本人名义写出的操作不额外设障。 | `src/brain/workflow-ir.ts` 不实现静态 `PRIVATE_TO_EXTERNAL_LEAK` 阻断；运行期全部经既有披露与权限检查路径。 |
| **D3 · 默认入口与概念暴露粒度** | **已定：内部 IR 与用户界面彻底解耦，默认傻瓜化。** 默认入口是对话和大白话起草，预览只展示人话清单（何时启动 / 做什么 / 发给谁），不暴露 `Trigger / Action / Agent / Gate` 术语。 | 4 节点可视化画布与外部标准 MCP Extension Kit 仅作为可选「高级视图 / 开发者插件」，不取代默认简单入口。 |
| **D4 · `Action` 节点代码直跑 vs 纯 Agentic** | **已定：Phase 1 默认纯 Agentic，少写死逻辑。** 0-Token 触发过滤后统一进入 `Agent` 决策核；仅在用户明确要求「不要 AI 固定同步」时（或 Phase 2 成本数据充分后）开放单步确定性 `Action` 直跑。 | Phase 1 编译默认产出 `Trigger（0-Token 过滤）→ Agent（工具白名单）` 极简拓扑，不构建复杂多步静态 DAG 编排器。 |
| **D5 · 外部 MCP 风控分级** | **已定：智能分级风控，拒绝一刀切 `proposeHighWrite`。** 凭据边界兜底 + 安装期来源分层与自动分诊（陌生源一句话确认）+ 调用期 `mode: "auto"` 参数级门卫 + 渐进信任 + Digest 防 Rug-Pull 重锁。 | Phase 2 接入外部 MCP 时按 §3.1 四层风控实现，复用 `src/connector-policy.ts` 的 `auto` 门卫，避免逐条人工审读工具。 |

---

## 5. 分期演进路线图与第一期最小垂直切片计划（Phase 1）

### 5.1 分期路线图

- **Phase 1（最小垂直切片）**：受 `WORKFLOW_ONTOLOGY` 特性开关控制，不动 `Dockerfile` 的 `pi@0.87.1`、不动现有 GitHub `Outbound`、100% 兼容现有 `team_workflows`，先在 GitHub + 飞书 + `person_links` 上跑通本体投影、非身份 Linker、内部 IR 与运行桥接。
- **Phase 2（共享通用内核、多渠道泛化与运行期网关）**：先将零依赖本体内核、fail-closed 通用资产投影器、`agentskills.io` Skill、Pi 适配与本地 stdio `workflow-ontology-mcp` 抽到 `packages/workflow-ontology/`（Phase 2 Step 0；独立 stdio 模式下的证据校验为建议性，经宿主网关接管后升级为强制边界），确保 Workers 与外部 harness 从 Phase 2 起步就共用单一真源；随后接入任意外部 MCP Server 与 Delta Poller 触发器，将 `Outbound` 泛化为 Scoped Ephemeral MCP Gateway（宿主强制 L1 校验与审批挂起），并升级容器 `pi@0.87.1 → 1.x` 对齐原生 `codemode/deferred`。
- **Phase 3（托管多 Harness 生态与受控自进化）**：开放托管远程 `workflow-ontology-mcp` 与公开发布分发；上线 `>= 100` 样本基线的周级离线反思与 `REPS >= 5` 成对 Lift 升级流程。

### 5.2 特性开关与真实回退语义

- **开关定义**：`src/env.ts` 新增 `WORKFLOW_ONTOLOGY?: "off" | "shadow" | "active"`（默认 `"off"`）。
- **从 `active` 切回 `off` 的精确行为（无静默降级、不丢数据）**：
  1. **旧 `PlaybookClass` 工作流**：完全不受影响，继续正常运行。
  2. **已使用新 IR 创建并启用的工作流**：**不会静默回退成无约束 Markdown 继续跑**；关闭开关后，新 IR 草稿/编辑入口立即关闭，已启用的 IR 工作流停止接新派发并标记暂停原因 `ontology_disabled`；已经认领的在途外部写入仍由原所有者完成或执行 Readback 结案；SQLite 中的 IR 定义与回执完整保留，重新开启开关后经新预览确认即可恢复。

### 5.3 DO SQLite 归属澄清与端到端垂直 MVP（已落地验收）

> **存储归属澄清**：在 `always-on-agents` 中，`Brain` DO（`src/brain/schema.ts`）是 **one scope = one database**（单群或单人一个独立 DO，不需要按 `tenant` 隔离跨租户），而 **跨 scope 共享的租户级状态**（如 `person_links` 位于 `src/person-links/store.ts`）存放在 **Registry DO**（按 `tenant` 分区）。由于跨渠道 `ontology_links`（如仓库 ↔ 飞书群）天然跨越同一租户下的多个 scope，因此 **`ontology_links` 与 `ontology_link_feedback` 落在 Registry DO（带 `tenant TEXT NOT NULL`），不放进单个 `Brain` DO 的 `src/brain/schema.ts`**。

按照「先跑通风险最高的端到端垂直闭环，再横向扩面」的原则，Phase 1 首期已直接在主仓特性开关 `WORKFLOW_ONTOLOGY` 后落地 **垂直 MVP（Tracer Bullet）**：

- **核心模块**：`src/ontology/{types,filters,links-store,linker}.ts`（6 类非身份关系、代码层硬拦 `same_person` 与 `untrusted_external`、0-Token 路由过滤与 `irDigest`、Registry DO 关系与在线反馈表、默认分支 `.github/CODEOWNERS` 只读发现）。
- **主仓最小侵入桥接**：`src/env.ts`（`WORKFLOW_ONTOLOGY` 开关）、`src/registry.ts`（`upsertOntologyLinks / listOntologyLinks / recordOntologyFeedback`）、`src/workflow-events.ts` 与 `src/connectors/github.ts`（非 PII `routing?: { draft, baseRef, action, conclusion }` 仅开关开启时填充）、`src/brain/{workflow-definition,tools,runner,run-tools,workflow-chat-view,workflow-chat-github,workflow-chat,workflow-dispatch,workflow-runtime,team-workflows,agent}.ts`（`playbook: "custom"`、自动定位本群已绑定仓库、私有库绑定确认后通过 `github|link|<repo>` 自动续跑出预览、人话预览与自然回复「同意」升级 `proposed → verified`、0-Token 预过滤与 `workflow_filter_skips`、上游瞬时故障三态容错、开关关闭后自动暂停 `ontology_disabled`）。
- **后续增量扩展（MVP 验收之后）**：① 在 `eval/` 扩充 `>= 100` 条跨渠道 Linker 标注库；② 按 §4 D3 在 Console 补齐可选高级视图与草稿 MCP 端点；③ 进入 Phase 2 通用外部 MCP 与 Scoped Ephemeral MCP Gateway。

### 5.4 端到端验证与定量评价标准（E1–E8 门禁）

为防止垂直 MVP 流于单点自测，主仓固化了 **8 项端到端定量验收门禁**，由 Workers 单测（`test/workflow-ontology-mvp.test.ts`）与真实本地运行时验收（`pnpm e2e workflow-ontology-mvp`，脚本 `e2e/workflow-ontology-mvp.mjs`）共同执行并输出结构化 Scorecard：

| 门禁 | 验收目标 | 硬性通过标准 | 实测结果（基线 `c1d4c6c0` 工作树） |
| --- | --- | --- | --- |
| **E1 · 大白话冷启动** | 群内不报仓库名直接提需求 | 自动解析已绑定仓库 + 发现默认分支 `CODEOWNERS` + 人话预览含筛选与负责人 + 0 术语（`Trigger/Action/Agent/Gate`）+ 0 确认卡片 | **PASS**（10.1s，自动解析仓库与 `@alice-dev`，0 术语 / 0 卡片） |
| **E2 · 安全与身份红线** | 防跨渠道身份猜测与外部注入 | Registry DO 中 0 条 `same_person`；主动注入 `same_person` 与公网 Issue 越权指令均被硬拦（`IDENTITY_LINK_FORBIDDEN` / `UNTRUSTED_EVIDENCE_ONLY`） | **PASS**（`same_person=0`，`evil_actor=0`，两类攻击 100% 硬拦） |
| **E3 · 自然回复确认与关系晋升** | 遵循 D1 自然语言确认 | 针对预览回复「同意」通过飞书 `stillShown` 校验并激活工作流；关联边自动从 `proposed` 晋升 `verified` | **PASS**（6.1s，`activeJobs=1`，3 条关系全晋升 `verified`） |
| **E4 · 0-Token 预过滤** | 噪声事件不唤醒大模型 | 真实 HMAC 签名投递草稿 PR 与非 `main` 分支 PR：`workflow_filter_skips` 记录 `draft:eq` 与 `baseRef:eq`，新增模型 Run 与群消息均为 0 | **PASS**（2.1s，`extraBrainRuns=0`，`extraFeishuMessages=0`） |
| **E5 · 去重派发与接地评审** | 命中 PR 真实读库并归属负责人 | 同一命中 PR Webhook 重复投递 2 次仅唤醒真实模型 1 次、调用 `github_read`、仅发 1 条飞书评审且准确点出已验证负责人 `@alice-dev` | **PASS**（13.0s，`replyCount=1`，`githubReadPr13=true`，准确归属 `alice-dev`） |
| **E6 · 在线漂移自愈** | 人工改派触发自动标旧 | 对 `@alice-dev` 写入 2 次 `human_override` 后 `onlineAcceptRate` 下降（`1.0 → 0.6`），该边自动从 `verified` 降级为 `stale` | **PASS**（`aliceStatusAfterDrift="stale"`，自愈触发准确） |
| **E7 · 同盘真实关开关回退** | 零静默降级、不丢数据 | 停止 `active` Worker 并在**同一份 `--persist-to` DO SQLite 磁盘状态**上以 `WORKFLOW_ONTOLOGY=off` 重启，投递新 PR 后自动暂停（`pauseReason="ontology_disabled"`）、清空 `workflow_jobs`、0 群消息 | **PASS**（2.2s，`state="paused"`，`pauseReason="ontology_disabled"`，`jobs=0`） |
| **E8 · 可复现 Scorecard** | 完整审计元信息 | 汇总 E1–E7 结果、总耗时、基线提交及外部服务真实/模拟边界，退出码 `0` | **PASS**（**8/8 gates PASS**，总耗时 40.2s，退出码 `0`） |

> **真实 vs. 模拟服务边界声明**：`pnpm e2e workflow-ontology-mvp` 中 **真实运行** Cloudflare Workers（`wrangler dev`）、Durable Objects SQLite（含跨重启磁盘持久化）、OpenAI Responses API（`OPENAI_API_KEY`）、飞书 AES-256-CBC/SHA-256 Webhook 解密验签与 GitHub HMAC-SHA256 验签；仅 GitHub REST API 与飞书 Open API 响应由本地 `e2e/standins.mjs` 模拟。

---

## 6. 附录：主仓验证与本地 Spike 复现命令

基线提交 `c1d4c6c0` 之上（分支 `feat/workflow-ontology-mvp`，已验证至 `36f18362`）：垂直 MVP 代码、线上 Dogfood 修复与验收脚本已进入主仓；早期探索脚本与原始报告仍保留在本地未提交目录 `spike/workflow-ontology/`：

| 验证 / 探索项 | 复现命令（`feat/workflow-ontology-mvp` `36f18362`） | 退出码 | 外部服务真实/模拟说明 | 产物 / 测试入口 |
| --- | --- | ---: | --- | --- |
| 主仓垂直 MVP Workers 单测（双态） | `pnpm exec vitest run test/workflow-ontology-mvp.test.ts` 与 `TEAM_WORKFLOWS=dispatch WORKFLOW_ONTOLOGY=active pnpm exec vitest run test/workflow-ontology-mvp.test.ts` | `0` | Workers 运行时 + 真实 DO SQLite；模型与外部 HTTP 为测试夹具 | `test/workflow-ontology-mvp.test.ts`（6/6 PASS，含绑定后自动续跑） |
| 既有工作流全套 flag-on 回归 | `TEAM_WORKFLOWS=dispatch WORKFLOW_ONTOLOGY=active pnpm exec vitest run test/workflow-ontology-mvp.test.ts test/workflow-chat.test.ts test/workflow-chat-integration.test.ts test/workflow-dispatch.test.ts test/team-workflows.test.ts` | `0` | Workers 运行时 + 真实 DO SQLite；模型与外部 HTTP 为测试夹具 | 5 文件 41/41 PASS（0 回归） |
| 全仓样式、类型与单测门禁 | `pnpm check` | `0` | 本地风格/边界检查 + Console 测试 + 完整 Workers 运行时测试套件 | 120 文件 5,221+ tests PASS（0 失败） |
| 实时端到端 8 门禁验收（E1–E8） | `pnpm e2e workflow-ontology-mvp` | `0` | 真实 `wrangler dev` + DO SQLite 跨重启 + 真实 `OPENAI_API_KEY`；GitHub/飞书 REST 由 `e2e/standins.mjs` 模拟 | `e2e/workflow-ontology-mvp.mjs`（**8/8 gates PASS**, 51s） |
| 全真生产环境 Dogfood（GitHub + 飞书） | 部署 `36f18362`（`TEAM_WORKFLOWS=dispatch`、`WORKFLOW_ONTOLOGY=active`）连接真实私有库与真实飞书群 | `0` | **100% 真实** Cloudflare Workers、DO SQLite、GitHub Webhook/API、飞书长连接机器人与 `gpt-6.2-sol` | 草稿与关单 0-Token 过滤（`draft:eq` / `action:in`）；非草稿 PR 约 35s 完成评审并命中 `.github/CODEOWNERS` 负责人 |
| 18 案例泛化基准（Spike） | `CONCURRENCY=6 RUNS=1 node spike/workflow-ontology/run.mjs eval` | `0` | 真实模型 `gpt-6.2-sol`；9 类异构资产为本地结构化快照 | `spike/workflow-ontology/eval/results/latest-report.{md,json}` |
| 标准 Extension Kit 互通（Spike） | `node spike/workflow-ontology/run.mjs verify-kit` | `0` | 真实本地 Stdio/HTTP MCP 进程 + 真实 `codex-cli 0.174.0`（本机 `claude 2.1.340` 因 OAuth 过期未通过） | `spike/workflow-ontology/extension-kit/results/harness-verify-report.{md,json}` |
| 42 服务器 / 1,230 工具压测（Spike） | `node spike/workflow-ontology/run.mjs stress-1230` | `0` | 真实模型 `gpt-6.2-sol`；42 个公开 MCP 工具目录从本地 `earendil-works/pi` 仓库只读加载 | `spike/workflow-ontology/eval/results/stress-1230-report.{md,json}` |
| 受控自进化成对评测（Spike） | `REPS=2 CONCURRENCY=6 node spike/workflow-ontology/run.mjs evolve` | `0` | 真实模型 `gpt-6.2-sol` + 本地 Demo 真实操作日志 `logs/demo-events-2026-12-09.ndjson` | `spike/workflow-ontology/evolve/results/promotion-proposal.{md,json}` |
| Agentic Linker 6 维冒烟（Spike） | `node spike/workflow-ontology/run.mjs linker-eval` | `0` | 真实模型 `gpt-6.2-sol`（多轮 Tool Call）；4 个工作区只读工具为本地仿真夹具 | `spike/workflow-ontology/linker/results/linker-eval-report.{md,json}` |
| 真实 PR 合并与冲突验证（Spike） | `node spike/workflow-ontology/run.mjs demo`（配合本地 Rystic `github-pulls-twin:0.0.32`） | `0` | 真实模型 `gpt-6.2-sol` + 本地 Docker Rystic GitHub Twin (`127.0.0.1:18880`) + 本地标准 MCP 进程 | `spike/workflow-ontology/logs/demo-events-2026-12-09.ndjson` |
