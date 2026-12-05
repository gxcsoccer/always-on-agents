# RFC · Team workflows and orchestrating them in chat

[简体中文](team-workflows.zh-CN.md) · Proposed · Steps 3 and 4 of the [connector-manifest plan](connector-manifest.md)

One team wants a weekly draft of its release notes. Another wants to read each substantive review, try one CI repair and ask about merging once two approvals stand. Both should be able to describe that in chat, see exactly what will run, and change their minds there. The same connector can serve both. This RFC specifies the product and its acceptance criteria. The manifest supplies the declaration and execution contracts. [Manifest §6](connector-manifest.md#6-what-the-model-sees-and-what-a-workflow-will-need) · [GitHub integration §27](github-integration.zh-CN.md#27-第-7-步的实现说明)

## 1. A workflow the team can own

A workflow is **one or more trigger bindings + one pinned skill + allowed tools + one destination + the setter’s frozen authority**. Its scope is a team, group or repository in one tenant. The destination is the audience that may receive its reports. A provider write has its own concrete target, and an approval has its own eligible route. Neither creates a second reporting destination. Two audiences require two separately previewed bindings.

Use the manifest’s `WorkProposal → Preview → WorkSpec`. A trigger pins its declaration and filters. A schedule also names the cadence, IANA time zone and optional read-only change probe. A skill is either a bundled revision or the exact Markdown adopted by the team. Tool references pin declarations and bound operations on the selected resources. Selecting a general API tool does not authorize every method it can express. The owner stores `SetterAuthority` alongside the activated spec. It resolves every grant at one verified entry. A linked identity, webhook sender or later speaker supplies no substitute credential.

| Lifecycle | What the owner persists and what a person can do |
| --- | --- |
| Draft | Describe a goal, start from a bundled playbook, or fork a team revision the caller may read. Edit the text, triggers and constraints in chat. Nothing listens or runs. |
| Preview | Show the canonical spec, exact text or diff, budget, estimated turns per day, evidence of readiness, authority, destination and possible effects. Bind the digest to the caller, place, expected generation, expiry and message shown. Editing invalidates the preview. |
| Active | A qualifying natural reply activates that exact digest. The owner atomically records the confirmed skill revision, new generation and durable registration intents. Retry registration with the same keys. An undelivered preview or stale confirmation cannot activate work. |
| Paused | Invalidate pending dispatch and unclaimed effects across **all** triggers. State why and what would resume. Resume by fresh preview, eligibility check and confirmation, with a new generation. Events from the paused interval are not replayed automatically. |
| Stopped / deleted | Stop closes intake, cancels schedules and disables old-generation effects immediately. Delete additionally removes the manageable instance and retains a minimal tombstone and required receipts. A claimed external write finishes or is reconciled by its original owner. A new instance starts as a draft. |

The version the person accepts covers the full spec digest, selected skill text, displayed grant bindings, destination, trigger filters and spend ceiling. Store the confirmation event and expected generation with it. A required capability gap leaves the candidate waiting. Its triggers stay dormant while any previous active generation continues under its original terms. Read the missing event or permission from the connector’s readiness evidence, explain which feature it enables, and route the product’s repair link only to an eligible person. The provider may require that person’s consent. The product handles routing and rechecks automatically. When ready, offer the exact preview for confirmation or refresh it if it expired or changed. No shell command, credential copying or operator-to-operator handoff is part of setup.

A skill revision identifies immutable content. A workflow generation identifies a particular activation, including the allowed tools, budget ceiling, skill, destination and authority. Fork copies readable instructions and permitted configuration suggestions, records provenance, and starts with empty grants, approvals and run history. A bundle update leaves pinned revisions alone. Editing an active workflow produces a candidate alongside the running generation. Only confirmation replaces it. A stale edit shows the current diff. Pausing a shared team skill inhibits all dependent generations, including queued turns. Deleting it retires its revisions from execution. Rolling back selects an old readable revision in a **new** preview.

The setter or a verified member with equivalent rights to the **same place, resource and actions** may edit or stop. To keep the existing grants, the original setter confirms. To take over, the qualified member confirms their own displayed authority for the next generation. Pause, resume and delete also check the caller’s current rights, the exact binding and its generation. A stop uses the caller’s control rights. Only the agent administrator adjusts quotas. These are already settled decisions. [Manifest §11](connector-manifest.md#11-owner-decisions)

## 2. From a fire to a decision

1. **Receive.** A channel verifies delivery, resolves the resource and normalizes an envelope. A schedule uses its binding and original due time. Match active trigger filters. The binding owner transactionally assigns the generation and arrival sequence. The unique key includes the workflow, generation and logical source event/revision or scheduled occurrence. Record all matching triggers on one envelope. Redelivery retains the original generation.
2. **Coalesce.** The first pending envelope fixes the deadline for the batch. Review and CI workflows default to about 10 seconds and other workflows to 1 second. The interval is configurable per binding. Later arrivals leave the deadline in place. Seal earlier if the batch fills. Persist all admitted member references in order with the logical turn key. Events committed after sealing go to the next batch. A duplicate review plus one CI failure within that window yields one turn with two envelopes. Independent attempts and reviews retain their own evidence. An unchanged scheduled probe skips only its occurrence. A simultaneous review can still wake the turn. A failed probe or the existing skip ceiling takes the normal wake path. [Recurring probes](recurring-probes-and-budget-control.md)
3. **Admit.** Check the live generation, skill digest and lifecycle, original entry, grants, destination, disclosure proofs and budget. Recheck each envelope before it enters a shared model context. Omit material the audience cannot see, including suggestive metadata. If nothing may be shown or done, record the safe reason. A revoked grant pauses the affected binding. A worker receives the granted subset for that call and returns through the same source and destination checks. An unknown provider response waits for a bounded recheck.
4. **Deliberate.** Load that pinned skill in the turn’s language with its provenance, the admissible ordered envelopes, visible prior receipts and the remaining budget. Offer the intersection of the activated allowlist, deployed declarations, executor capabilities and current authority. **The model chooses each next step** from these tools and their results. It can read another fact, hand off a bounded task, ask for clarification, propose a write, report or finish quietly. A playbook provides judgement criteria. Its paragraphs do not compile into a sequence of jobs.
5. **Act and settle.** The tool owner validates the actual effect, live scope and audience at use. Low-impact writes require their existing admissible instruction and authority. A high-impact tool can only offer a concrete proposal. §27 freezes the target, revision and effect, verifies the eligible human reply, rechecks and claims once, then sends. A changed head invalidates the proposal. A crash after send leads to readback and a receipt of `done`, `reached`, `refused` or `unknown`. Replay reuses the turn, call and delivery keys. A decision already claimed never starts a second send.

For example, two reviews on the same head and a failed check may all arrive together. The model can read whether the reviews still count, discover the failure belongs to an earlier head, and propose merging the current one if the playbook allows. The merge owner still checks the exact head, branch protections and approval. If a change request stands instead, the model can send one concise question or stay quiet. The same binding and runtime support both outcomes.

## 3. Four bundled GitHub playbooks

Each block contains the **playbook text** the setter adopts. Triggers and tools are starting suggestions expressed as capabilities. Preview resolves them to available versioned declarations, operation bounds and effects. A missing adapter is a visible gap. Each example uses the current repository and conversation only after the host can establish both. A team can replace the playbook text or compose other declared triggers and tools without a new handler. A new external effect requires a reviewed capability.

### PR review loop

> Read the current diff, reviews and outstanding requests. Focus on substantive changes since the last report. Explain actionable feedback together with its evidence. If two distinct eligible approvals still apply to this head and required checks pass, offer to merge. If evidence is incomplete, say what is missing. Let a quiet update pass.

**Triggers** · PR opened, head changed and review submitted. Optionally add a check completion if the team wants the merge suggestion as soon as checks finish. **Tools** · Read PR/diff/reviews/checks, report here and optionally propose merge. Posting a review or voting requires its own selected capability. An approve/request-changes vote requires the original requester’s personal approval route.

**Chat** · “Follow reviews here. Tell us the blockers and ask before merging.” → “I can read new reviews and current checks for this PR, summarize here and propose a merge after two valid approvals and passing required checks. Each merge needs approval for its exact head. Enable?” → “OK.”

### CI failure follow-up and repair

> Verify which failing checks belong to the current PR head. Group failures with the same cause and explain the evidence. If a small repair looks justified, prepare and test one patch. Show what changed before any push. Follow the resulting head until its expected checks settle. Report unknown or incomplete evidence honestly.

**Triggers** · Failed check/run, new attempt, check completion and head change for the same PR. **Tools** · Read CI facts, delegate diagnosis and a bounded local repair, propose the existing CI push, verify and report. A watch notification alone cannot start a repair. The frozen patch goes to the eligible writer on the target PR for approval. Chat can veto or stop it. A green sibling job cannot establish success. [CI follow-up](ci-followup.zh-CN.md) · [GitHub integration §27](github-integration.zh-CN.md#27-第-7-步的实现说明)

**Chat** · “When CI breaks, try one fix and tell us here.” → “One tested patch per incident. The push is approved on the PR. Should I start following this repository?” → “Yes.” Later, “The patch is ready. The approval question is on the PR.” The workflow activation reply authorizes no push.

### Issue triage

> Read the new issue and search visible open issues for duplicates. Suggest an existing label and one next question if the report is incomplete. Apply a label only when the team has enabled that action and the evidence fits. Group uncertain cases for a person. Leave closing and assignment to the team.

**Triggers** · Issue opened or substantive edit. **Tools** · Read issue, search, list existing labels and report here. Optional low-impact add-label on matching issues. The default has no close, assignment or public comment.

**Chat** · “Triage incoming issues but let us choose labels.” → “I’ll compare new reports with open issues and suggest labels here. GitHub stays read-only. Enable?” → “Yes.”

### Release notes

> Compare merged changes since the last delivered release-note boundary. Group user-visible changes, call out breaking changes and link to sources the audience can open. Explain gaps in coverage. Send one draft here. Advance the boundary only after its delivery receipt.

**Triggers** · Weekly schedule with an explicit time zone, or a selected tag event if available. **Tools** · Read tags, compare revisions, read merged PRs and report a draft here. A first preview fixes the starting tag or time. Publishing a release is outside this default and requires a supported, separately approved operation.

**Chat** · “Friday at four, draft the release notes here.” → “Friday at 16:00 in which time zone, and from which tag for the first draft?” → “Shanghai, from the latest released tag.” → “I’ll pin that starting tag, read merged changes and send a draft only here. Enable?” → “Yes.”

## 4. Orchestrating in chat

The entry point is a normal conversation. The model can use a bundled skill, fork it, draft new text, combine declared triggers or ask one question about an unresolved resource. A one-off question can finish with a read. Discovery and draft edits have no external effects. Preview shows the **exact text or diff**, scope/resource, event filters or time zone, one destination, who acts under which bound authority, tools and possible effects, stopping condition, spend ceiling, estimated logical turns per day and any gap. Base the estimate on the schedule and recent matching events after coalescing. Identify uncertainty when event history is sparse. The host binds the version shown to a verified message. The setter answers in ordinary language. Ambiguity, a quotation, a conditional reply or a competing preview gets a clarification. An edit, expiry or changed authority requires a new preview. Buttons are optional.

These Chinese dialogues illustrate distinct decisions in the product.

- **Create and customize.** 用户：「从评审流程改一份给我们。新 PR、评审、CI 失败都看，每天上午九点再汇总。有两份批准才问是否合并。」助手：「按上海时间吗？结果都发这里？」用户：「对。」助手：「草稿正文是『读当前 head 的评审和 CI，重要变化发这里。两份有效批准且检查通过才提议合并』。限当前仓库，三种事件加每日九点。沿用你在这里的仓库读取授权。按近期同类事件估算，归并后每天约 12 轮，每个 UTC 日最多 100 万 token。合并另问。启用这版吗？」用户：「同意。」
- **Resolve a gap.** 助手：「这里能读 PR，但暂时收不到评审提交事件。你可以在当前对话打开权限引导，也可以改成每小时检查一次。」用户：「改成每小时。」助手展示新预览和成本。用户：「就按这版。」 If the gap requires a different eligible person, the product routes the scoped request privately, records the pending state and rechecks provider evidence on return. Optional degraded behaviour always gets a changed preview.
- **Edit or take over.** 成员：「只在工作日通知，我来维护。」助手：「你在这里对同一仓库和动作有相同权限。差异是周一至周五通知，下一版用你本人的授权。之前待批准的操作不会跟过来。启用吗？」成员：「ok。」 If they want the former setter’s grant, the product asks that setter to confirm instead.
- **Pause, resume, delete.** 用户：「先暂停发布说明。」助手：「已暂停。周五不会发。」用户：「恢复，只在周一发。」助手展示新版本、时区和授权，确认后恢复。用户：「删掉这条发布说明。」助手确认唯一对象后回报已删除。若有两个对象都符合，先问选哪条。 No control changes the other workflow’s state.

## 5. Authority, budget and feedback

**Instruction and disclosure boundaries.** Team Markdown is versioned setter-level text. It cannot run code, add tools, choose a stronger identity, expose a private result, grant permission or approve an operation. A PR body, comment, retrieved document or worker result remains attributed data. Changes to team instructions require a fresh preview. Verify source proofs before shared model input, worker handoff, delivery, retry and opening a receipt. The one destination must be admissible for every included source. Redact or withhold restricted material, including titles and links. A more private destination is a separate, confirmed binding.

**Spending.** Each PR review or CI follow-up and repair workflow defaults to 1,000,000 tokens per UTC day. Each issue triage or release notes workflow defaults to 200,000. A turn defaults to eight model steps and each failure to one repair attempt when repair is enabled. Agent administrators can adjust these limits. Reserve before each model turn or delegated task against the minimum remaining workflow, scope, tenant and applicable CI/worker ceilings. Attribute actual usage back to the same workflow and UTC day; retain an interrupted reservation until settled conservatively. Share the workflow ledger across generations, retries and overlapping triggers. Team forks still share the parent scope and tenant limits. Exhaustion parks sealed work with one safe notice. A quota increase or UTC reset promptly rechecks relevance, identity and generation. The independent scope control reserve can interpret a stop or clarify the target. If that reserve also runs out, an authenticated direct stop remains available through the same in-product control. It cannot run a playbook or approve a write. [Budget and control design](recurring-probes-and-budget-control.md)

**Storms and loops.** Allow one active logical turn per binding. Admit up to 32 envelopes per batch and queue up to 256 per binding. Preserve order and apply backpressure before expensive reads. On overflow persist an explicit gap, coalesce its alert and reconcile authoritative state when possible. If historical events cannot be recovered, disclose incomplete coverage. Tag outbound effects with their originating workflow and receipt. Correlate returning provider events to the actual write before suppressing a self-echo. A new head’s independent CI failure still matters. Charge each downstream workflow hop. After three hops, pause further propagation and record the reason. Track receipts and source references, never infer authorship from text. Pausing wins over unclaimed work; already claimed writes keep their original readback path.

## 6. Running and the Step 5 pages

> PR review loop · Active · Current repository → this group · Uses the setter’s bound entry · Two events in the last turn · Waiting for merge approval

A paused row says who may resume it and why it stopped. A budget wait shows usage, ceiling and next recheck. Detailed text and references appear only for an eligible viewer.

Within the connector console, **Running** (`/running`) links to **Team playbooks** (`/playbooks/{id}`) for the exact revision or fork, **Readiness** (`/readiness`) for a gap, **Authorizations** (`/authorizations`) for the viewer-appropriate grant state, **Bindings** (`/bindings`) for the destination and resource, and **Writes** (`/writes`) for an eligible operation receipt. These are the Step 5 page contracts under `/v1/agents/{agent}/connectors/{connector}`. Readiness and Authorizations already have server routes. The workflow row and playbook controls are proposed here. Aggregate over the actual Registry, Brain and operation owners. Filter before counts, pagination and links, and check rights again when opening a detail. Pause/stop uses the same generation-checked owner command as chat. [Console routes and evidence](connector-manifest.md#9-step-5-console-projection)

## 7. Industry practice

| Evidence | Design choice here |
| --- | --- |
| eve loads skill instructions on demand, schedules can start a turn, and channels translate inbound events and route replies. Its dynamic schedules are a separate runtime surface. [Getting started](https://eve.dev/docs/getting-started) · [Skills](https://eve.dev/docs/skills) · [Schedules](https://eve.dev/docs/schedules) · [Dynamic schedules](https://eve.dev/docs/dynamic-schedules) · [Channels](https://eve.dev/docs/channels) | Adopt the separation of playbook, trigger and delivery. Bind a team-authored revision and its setter at activation. |
| GitHub Actions offers reusable workflows and concurrency groups controlling running and pending work. [Reuse](https://docs.github.com/en/actions/concepts/workflows-and-actions/reusing-workflow-configurations) · [Concurrency](https://docs.github.com/en/actions/concepts/workflows-and-actions/concurrency) | Reuse a versioned definition and serialize a binding’s turns. Preserve distinct event revisions when coalescing. |
| Zapier Agents lets an author choose actions the agent can use. Publishing activates the trigger, and a new draft can coexist with the published version. [Selecting actions](https://help.zapier.com/hc/en-us/articles/26028298697485-Use-actions-on-Zapier-Agents) · [Publishing and versions](https://help.zapier.com/hc/en-us/articles/42070243063053-Publish-and-manage-agent-versions) | An edit can be previewed in chat while the confirmed generation continues to serve. |
| n8n can hold a selected AI tool call for a person to review through a channel. [Human approval for tools](https://docs.n8n.io/advanced-ai/human-in-the-loop-tools/) | Keep workflow activation separate from high-impact tool approval and bind each decision to its eligible route. |
| Temporal’s Continue-As-New starts a fresh history for long-lived work. [Continue-As-New](https://docs.temporal.io/workflow-execution/continue-as-new) | Bound what one turn carries. Continue from durable evidence and cursors while preserving the causal link. |

## 8. Delivery, acceptance and confirmed owner decisions

The private [definition owner](../../src/brain/team-workflows.ts) implements 3A in `TEAM_WORKFLOWS=shadow` mode. Leave the flag unset for the default path. A trusted host binds the tenant, catalogue, scope rights, grant checks and verified message receipts. Publish pins the bundled text and its registered playbook class. An explicit fork starts a new scoped history. Editing a candidate leaves the active revision running. Preview returns the exact text, bound triggers, destination, tool effects, authority, estimate and limits. Confirm records the activation and all registration intents atomically after checking the reply to the delivered preview. Pause, stop and delete check the current generation. Dispatch belongs to 3B and chat orchestration to Step 4.

| Delivery slice | Evidence required to proceed |
| --- | --- |
| 3A · Definitions, forks and lifecycle | Publish a bundled revision and fork it into a scoped team skill with no code change. Edit the fork while the original runs. A stale reply, a revoked grant and an unauthorized member activate nothing. A replayed confirmation creates exactly one generation. |
| 3B · Dispatch and bundled playbooks | Execute all four on fixtures. Check their 10-second and 1-second default windows, then vary one binding’s interval. A full batch seals early and a fourth downstream hop pauses with a reason. For the four-trigger custom example, deliver one review twice and one CI failure inside the window. Expect one model turn with two ordered envelopes. Pause before dispatch yields zero turns. Replay after restart yields zero additional sends. Verify one approved repair at most and the release-note cursor across delivery failure. |
| 4 · Chat and capability guidance | Run Chinese and English conversations for create, edit, takeover, pause, resume and delete. Verify each preview shows its playbook’s daily token ceiling and estimated turns per day. Verify disclosures, natural confirmation and wrong-person/wrong-revision refusals. A missing review event offers guidance or a separately accepted fallback. A stop remains usable when ordinary work is budget-parked. |
| 5 handoff · Console projection | Compare Running, skill revision, gap and write receipts with chat for the same viewer. A less privileged viewer sees neither private titles nor revealing counts. A second connector can use these lifecycle and conversation contracts without a new dispatch branch or screen. |

The owner has already settled who may activate, edit, stop and set quotas, and how approvals and entry-specific grants work. The owner has confirmed the following defaults for implementation. [Recorded decisions](connector-manifest.md#11-owner-decisions)

| Owner decision | Adopted default |
| --- | --- |
| Which settings ship with the four playbooks? | **Decided.** Each of the four playbooks is opt-in. By default it observes and reports in the current conversation. Surface each conditional external effect in its own preview. Enable a supported repair path only on explicit adoption. |
| How much work can one workflow consume? | **Decided.** Per workflow per UTC day, allow 1,000,000 tokens for PR review or CI follow-up and repair, and 200,000 for issue triage or release notes. Default to eight model steps per turn and one repair attempt per failure. Agent administrators can adjust these limits. A tighter applicable ceiling wins. Show estimated turns per day in the preview. |
| How should bursts and cycles be bounded? | **Decided.** Use a configurable coalescing window of about 10 seconds for review and CI workflows, and 1 second for others. Allow one active turn per binding, 32 envelopes per batch and 256 pending per binding. After three downstream hops in a causal chain, pause and record why. |
| How long is a preview valid, and how does an old version return? | **Decided.** Expire an unanswered preview after 15 minutes. Show the diff again and obtain confirmation when resuming, restoring a previous revision or upgrading. A stopped workflow can be forked into a new draft. |
| How widely can a team share a playbook? | **Decided.** Share a team-authored skill within its declared scope. To use it elsewhere, explicitly fork the disclosable instructions and reconfirm the setter, destination and preview. Measure successful chat-only setups, unnecessary turns and duplicate deliveries before enabling broader discovery. |

Tracking one PR until merge is deferred because it overlaps with PR watch updates and timers. Later we’ll decide whether it becomes a workflow, stays a watch, or joins the review loop as a “notify on merge” option.
