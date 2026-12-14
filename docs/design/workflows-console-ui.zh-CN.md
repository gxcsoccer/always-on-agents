# 控制台「工作流」界面与交互设计规范（月光 v1）

本文档记录 `apps/console` 中外部工具工作流（`WorkflowList`、`WorkflowBuilder`、`McpWorkflowDetail`）的视觉结构、渐进披露层次与交互约定，与 [DESIGN.md](../../DESIGN.md) 和 [workflow-ontology-rfc.zh-CN.md](workflow-ontology-rfc.zh-CN.md) 保持一致。

## 1. 设计目标与硬约束

遵循月光 v1（D47–D57）五项准则：

- **结论先行**：列表页头直接说出当前需要处理的事项数量和状态；详情页若存在待批准外部写入或工具定义变化，决策框居首屏最高视觉层级。
- **克制去框**：除「正在等人拍板的决策框」和「新建多行输入盒」外，规则说明、工具列表、运行记录均不加多余外框，仅用发丝线分隔；同一视口至多保留 1 个墨色主按钮；彩色令牌仅用于状态圆点、聚焦环、审批/变更标记与红绿 Diff。
- **对称留白（960px 居中容器）**：列表、新建、详情共用 `max-width: 960px` 居中容器（`wf-shell`）；右侧 560px 运行详情抽屉展开时释放居中约束，保证左表可读且零横向溢出。
- **三层渐进披露（L0 → L1 → L2）**：
  - **L0 列表页**：结论页头 + 右对齐 `+ 新建工作流` 主按钮 + 按紧急度排序的无外框列表行 + 键盘巡航（`J`/`K`/`Enter`/`C`）。
  - **L1 规则说明（默认视图）**：去框瑞士网格（左 136px 次级标签列 + 右侧正文与行内控件），用大白话展示触发方式、筛选条件、处理说明、绑定工具与权限、汇报与停止条件。
  - **L2 流程概览与配置**：纵向 1px 脊线连接 `01`–`04` 里程碑，支持单步右侧展开「细节」、沿脊线就地展示「检查配置」回执，以及底部折叠的只读配置 JSON 与一键复制。
- **模型理解 + 宿主核验**：新建与一句话微调均交由模型理解自然语言意图，由宿主确定性核验工具存在性、只读轮询与筛选规则，未接入服务不会自动生成工具。

## 2. 共享组件清单（`apps/console/src/ui/workflow.tsx`）

所有工作流专用布局与交互均沉淀为月光 v1 共享组件，并在 `apps/console/src/preview/MoonGallery.tsx` 中注册双主题样例：

| 组件 | 职责 |
| --- | --- |
| `WorkflowHeader` / `WorkflowCrumb` | 960px 对称居中容器、左右对齐页头（标题 + 版本徽标 + 副标题 / 右侧操作）与顶栏返回面包屑 |
| `WorkflowComposer` | 多行浮起输入盒 + 底部已接入外部工具提示 + 下方 2×2 场景模板卡片网格 |
| `WorkflowDecisionBox` / `WorkflowDiffBlock` | 全页唯一浮起阴影决策框（外部写入审批 / 工具变更拦截 / 缺失工具引导），支持结构化参数表与红绿差异块 |
| `WorkflowMandate` / `WorkflowChipBar` / `WorkflowToolList` / `WorkflowAccountability` | 去框 L1 瑞士网格、虚线预设筛选芯片、发丝线工具权限列表与底部全宽名义行 |
| `WorkflowSpine` / `WorkflowCheckStrip` | 纵向连接脊线里程碑（`01`–`04`）、行内展开细节、脊线就地配置检查回执与折叠只读 JSON |
| `WorkflowRefiner` | 底部发丝线单行微调栏、快捷提示与待应用红绿 Diff 预览条（应用后配可撤销 Toast） |
| `WorkflowRecordList` / `WorkflowDrawerTimeline` | 去框运行记录行、已跳过事件折叠行，点击单行唤出右侧 560px `DetailPanel` 时间轴抽屉 |
| `HoldConfirmDialog` | 不可逆「永久停止工作流」弹窗中的 0.8 秒长按填充防误触按钮（收进页头 `···` 更多菜单） |

## 3. 验收标准

1. `pnpm check:console` 通过（所有颜色、字体、圆角、层级走 `brand/spec/moon.css` 令牌，状态色全部收敛在 `ui/status.css`）。
2. `pnpm console:verify-controls` 通过（1440px 与 390px 浅深色控件对比度、聚焦环与布局校验）。
3. 列表、新建（Step 1 / 缺失工具 / Step 2 规则说明与流程概览）、详情（审批决策框 / 工具变更 Diff / 脊线就地检查 / 底部微调 / 右侧 560px 运行抽屉）在 1440px 浅深色与 390px 移动端均无横向溢出且单主按钮不变量成立。
