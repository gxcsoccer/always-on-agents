# Console "Workflows" UI & Interaction Specification (Moon v1)

This document specifies the visual architecture, progressive disclosure layers, and interaction contracts for external-tool workflows (`WorkflowList`, `WorkflowBuilder`, `McpWorkflowDetail`) in `apps/console`, aligned with [DESIGN.md](../../DESIGN.md) and [workflow-ontology-rfc.md](workflow-ontology-rfc.md).

## 1. Design Principles & Guardrails

Following Moon v1 (D47–D57):

- **Conclusion first**: The list header states how many items need attention and why; on detail views, any pending external-write approval or upstream tool drift takes the top visual slot as the sole elevated decision box.
- **Restrained chrome**: Only active decision boxes and the multiline draft composer carry an elevated panel shadow. Rules, tool lists, and run histories sit framelessly on hairlines. At most one ink primary button appears per viewport; semantic color tokens stay confined to status marks, focus rings, approval/drift cues, and red/green diffs.
- **Symmetric 960px container**: List, Builder, and Detail share a centered `max-width: 960px` column (`wf-shell`) that relaxes fluidly when a 560px right-hand `DetailPanel` opens, keeping zero horizontal overflow.
- **Three-layer progressive disclosure (L0 → L1 → L2)**:
  - **L0 List**: Conclusion header with right-aligned `+ 新建工作流` CTA, urgency-sorted frameless rows, and silent keyboard cruise (`J`/`K`/`Enter`/`C`).
  - **L1 Plain-language rules (default)**: Frameless Swiss grid (`136px` secondary label column + content column) describing trigger, filters, instructions, bound tools/permissions, and destination/stop criteria without engineering jargon.
  - **L2 Process overview & config**: Vertical `1px` milestone spine (`01`–`04`) with per-step expandable details, on-spine configuration check receipts, and a collapsible read-only JSON view with copy action.
- **Model understands, host verifies**: Creation and in-place refinement send natural language to the model against the tenant's enabled tool catalog; the host deterministically validates tool existence, read-only polling, and routing filters, rejecting unconnected capabilities explicitly.

## 2. Shared UI Primitives (`apps/console/src/ui/workflow.tsx`)

All workflow patterns live as shared Moon v1 components demonstrated in both light and dark themes in `apps/console/src/preview/MoonGallery.tsx`:

| Component | Responsibility |
| --- | --- |
| `WorkflowHeader` / `WorkflowCrumb` | Centered 960px layout shell, split header (title + version badge + summary / right-aligned actions), and toolbar back breadcrumb |
| `WorkflowComposer` | Elevated multiline composer + connected-tool footer + 2×2 starter card grid |
| `WorkflowDecisionBox` / `WorkflowDiffBlock` | Sole elevated decision card (write approval, upstream tool drift, missing capability) with structured facts and red/green diff lines |
| `WorkflowMandate` / `WorkflowChipBar` / `WorkflowToolList` / `WorkflowAccountability` | Frameless L1 Swiss grid, dashed filter preset chips, hairline tool permission rows, and full-width bottom accountability bar |
| `WorkflowSpine` / `WorkflowCheckStrip` | Connected vertical milestone spine (`01`–`04`), inline step disclosures, on-spine config check receipts, and collapsible read-only JSON |
| `WorkflowRefiner` | Quiet bottom hairline refiner bar, quick-hint buttons, and red/green pending diff bar (paired with undoable toast on apply) |
| `WorkflowRecordList` / `WorkflowDrawerTimeline` | Frameless run history rows, skipped-event fold line, and 560px right-hand `DetailPanel` timeline drawer |
| `HoldConfirmDialog` | 0.8s press-and-hold confirmation button for irreversible workflow stop (tucked inside the header overflow menu) |

## 3. Verification Criteria

1. `pnpm check:console` passes (all paint, typography, corner, and layer tokens from `brand/spec/moon.css`; reserved status paint confined to `ui/status.css`).
2. `pnpm console:verify-controls` passes across 1440px and 390px in light and dark themes.
3. List, Builder (Step 1 / missing tools / Step 2 rules & spine), and Detail (approval box, tool drift diff, on-spine config check, bottom refiner, 560px run drawer) render with zero horizontal overflow and uphold the single-primary-button invariant.
