# Proposal · Recording the outcome of a reply turn

[简体中文](reply-run-outcomes.zh-CN.md) · Design for review against `github-integration`. A person should be able to tell whether their request ran, what reached the channel, and who stopped it. The unit is the logical turn that began with an input or trigger. The same turn can have several execution attempts, tasks and replies. [Reply panel §3–§6](https://github.com/gxcsoccer/always-on-agents/blob/1c39d0b16e188ae1108ce128031867b38cbb01d2/docs/design/reply-trace.zh-CN.md) · [Trace protocol RFC #323](https://github.com/gxcsoccer/always-on-agents/issues/323)

## 1. What is recorded

The console and the Feishu single page both read one canonical logical run record, `turn_runs`, through the same authorized lookup. Its required fields are the scoped `turn_id`, `outcome`, `reason_code`, `revision` and `decided_at`. The only optional reason subject is a typed opaque reference to a person, an authorization or a workflow. Anyone admitted to the run sees the same outcome enum. Independently redact the subject using the existing viewer rules, including after a grant or membership change. Reason codes use fixed language safe for everyone admitted to the run. Neither reader calculates a run outcome from outbox, tasks, continuations or spans. Keep `runs.status` for scheduler recovery. Store explicit inbound memberships, child work and outbound reply references at admission or creation. Link to the selected outbox attempt for its own receipt. For example, the turn can be executing while its acknowledgement is delivered. A notification that execution failed has its own delivery receipt and leaves the failure visible.

The Brain inserts one `turn_runs` row per admitted chat input or timer occurrence (timer plus original due time), even when policy refuses delegation before execution or a probe skips the model. Physical `runs` reference that row. The workflow binding owner inserts the same kind of logical run row per admitted source occurrence, including quiet ones. At seal, select one canonical member to own the batch. Mark the other members’ rows `merged` with a link to it. Replayed delivery finds the same occurrence and row. Never insert a synthetic scheduler run. Only the confirmed firing result can settle a timer occurrence. Project positive policy refusals at the trusted delegation decision point and partial outcomes from typed part results and the linked explanation. Ordinary tool filtering creates neither marker.

The owner commits the transition with the originating fact under the current revision or lease. When owners occupy separate durable objects, the source commits a pending typed transition with its fact and retries using the same source key and monotonic revision. The turn owner applies that decision exactly once to the single run row. Until it arrives, both readers see the last committed outcome. Duplicate inputs return the original record. A late receipt updates its own attempt, and a resumed wait links a new trace. Neither can reopen a stopped turn. Retries deliver outstanding decisions without asking a reader to reconstruct them. Execution, permissions and sends continue to use their native records. GitHub similarly distinguishes check lifecycle and conclusion. OpenTelemetry gives spans timing and a small technical status vocabulary. Keep the product reason in a typed field. [GitHub check runs](https://docs.github.com/en/rest/checks/runs#create-a-check-run) · [OpenTelemetry span status](https://opentelemetry.io/docs/specs/otel/trace/api/#set-status)

## 2. The twenty panel labels and one additional quiet outcome

The table defines the one enum stored on a run. A selected reply also exposes its own native delivery receipt. Its receipt never substitutes for the stored run outcome. When work settles, the owner writes the outcome of the required final answer using the linked final-send decision. In a multi-part request, the owner keeps the result of each required part. Intermediary acknowledgements, expired source text and missing optional telemetry cannot override the work outcome.

| Value | Panel label | First version | Owner and evidence at transition |
| --- | --- | --- | --- |
| `deciding` | 判断中 | — | Brain admits the inputs and starts deciding what to do (`input_admitted`). |
| `executing` | 执行中 | v1 | The execution owner accepts a handoff (`task_accepted`), or confirms that the child is running. |
| `queued` | 排队中 | v1 | Every newly admitted chat input, timer occurrence and workflow event starts with `input_queued`. Claiming the input advances or merges the turn. |
| `waiting_confirmation` | 等某人确认 | v1 | Request owner persists an open question and evidence that the eligible person was asked. |
| `waiting_grant` | 等某人授权 | v1 | Continuation owner records a shown authorization request with its generation and expiry. |
| `delivered` | 已送达 | v1 | Outbox or workflow delivery owner records channel acceptance for this response. |
| `answered` | 已答复 | — | Retention owner has removed the body and kept a correlated receive and confirmed final send (§4). |
| `delivery_unconfirmed` | 送达未确认 | v1 | A send attempt crossed the send boundary and its acknowledgement is uncertain. Reconcile by its original key. |
| `partial` | 部分完成 | — | Turn owner has a completed part, a specific unmet condition for another, and a reply explaining the gap. Retain references to all three. |
| `paused` | 已暂停 | — | Budget owner parks the turn on its reservation boundary, or workflow owner suspends its generation after grant revocation. Record checkpoint and reason. Resume requires fresh authority, relevance and budget. |
| `expired` | 已过期 | v1 | Wait owner atomically wins the deadline race for a still-open question (`wait_deadline`). |
| `unknown` | 状态未知 | v1 | Missing or conflicting evidence yields `missing_evidence` or `conflicting_evidence`. An unconfirmed worker handoff yields `task_unconfirmed`. |
| `no_reply` | 没有回复 | — | Chat runner finishes a request that owed a reply with no result, outstanding handoff, wait or outbound message. |
| `execution_error` | 执行出错 | v1 | Runner or executor records a terminal infrastructure error after retry handling. |
| `send_failed` | 发送失败 | v1 | Delivery owner has a definitive permanent refusal for the selected send. An uncertain earlier attempt remains visible. |
| `incomplete` | 没有完成 | — | Timer occurrence or workflow batch owner closes unmet required work, e.g. `step_limit`. A timer marked `done` only supplies the firing event. |
| `ineligible` | 按规则没有交办 | — | Admission policy rejects a **concrete delegation request** for the verified initiating principal. A tool missing from the offered set or an ordinary read supplies no such evidence. |
| `no_change` | 没有变化 | — | Probe owner commits `fingerprint_unchanged` for the skipped occurrence with the skip counter, before any model call. |
| `resumed` | 已恢复 | v1 | Only an authorization-triggered turn can finish here. The workflow owner commits the restored binding generation after checking membership, repository access and budget. `grant_restored` displays “GitHub 授权已恢复，工作流已继续运行。” with no attention indicator. |
| `nothing_to_report` | 无需汇报 | — | Dispatcher commits the explicit structured quiet decision (`explicit_quiet`) before releasing the current batch lease. |
| `stopped` | 已停止 | — | The run owner accepts an authorized stop and fences further work (§3). |
| `merged` | 已合并 | — | Queue owner seals distinct input turns into one canonical turn. Each absorbed turn references that target. Provider redelivery deduplicates to the original input. |

**Quiet completion.** A matching pre-model fingerprint writes `no_change / fingerprint_unchanged`. A model turn with an explicit structured quiet decision and no outstanding obligations writes the distinct outcome `nothing_to_report`. The owner selected 无需汇报 with the explanation “工作流已处理这次事件，没有向群里发消息。” The decision establishes the outcome. Show a reason only once a fixed quiet reason has actually been captured. Capturing finer reasons requires a playbook and dispatcher change after the first nine states. Reaching the cap with unfinished work writes `incomplete / step_limit`. A missing or ambiguous finish writes `unknown / missing_evidence`. Independent effects keep their receipts.

### Allowed transitions

At creation the deciding owner supplies an applicable row from the table above and its reason. After creation accept only the following moves, with the guard checked under the current revision. Within an open state a new verified wait, task or checkpoint can update its reason/revision. Replaying the same source decision is a no-op.

| From | Permitted next state and evidence |
| --- | --- |
| `queued` | `deciding` when claimed, `merged` when sealed into another turn, `paused` when parked. |
| `deciding`, `executing` | Move between them on a verified handoff or return. A shown question enables `waiting_confirmation` or `waiting_grant`. A budget/grant checkpoint enables `paused`. A proven final outcome may be `delivered`, `delivery_unconfirmed`, `send_failed`, `partial`, `execution_error`, `incomplete`, `no_reply`, `ineligible`, `no_change`, `nothing_to_report` or `resumed`, only under the respective evidence above. |
| Authorization confirmation | The setter’s accepted answer moves `waiting_confirmation` to `deciding`. Committing the restored generation settles that same turn as `resumed / grant_restored`. |
| Either `waiting_*` | `deciding` on an authorized answer or grant of the same generation, `expired` on a winning deadline, `paused` on a verified suspension. |
| `paused` | Return to its recorded open checkpoint only after revalidating the budget, grant and generation. |
| Any open state | `stopped` on an authorized stop that wins the fence. `unknown` on an explicit reconciliation failure. |
| `delivery_unconfirmed` | `delivered` on acceptance for the **same final attempt**, or `send_failed` on definitive negative reconciliation of all uncertain sends. A late receipt still settles the attempt after a turn stop. |
| `unknown` | Reconcile to the specific evidenced outcome only on new authoritative evidence for the same turn and attempt. A stop requires proof the turn is still open. |
| `delivered` | `answered` only on confirmed text purge with eligible event receipts. |
| Terminal | `answered`, `partial`, `expired`, `execution_error`, `send_failed`, `no_reply`, `incomplete`, `ineligible`, `no_change`, `nothing_to_report`, `stopped`, `merged`, `resumed` accept no subsequent outcome. A new attempt after terminal closure starts a linked turn. |

Test every permitted edge with and without its evidence. Enumerate every other enum pair and reject it. Race expiry against confirmation, stop against claim, late receipt against stop, and cleanup against delivery. Replay duplicate and reordered versions after restart. Assert each viewer sees the same committed outcome, including when a subject or an entire step is hidden.

## 3. Steps and stopping a turn

This change will add the minimal RFC #323 `spans` table to `github-integration`. It is the only durable step store for the detail panel and trace canvas. Within the owning scope, the primary key is `(trace_id, span_id)` using W3C IDs. A parent points inside that trace, and `links` carry cross-trace references. Persist `turn_id`, conversation and optional work/inbound/outbound references, `name`, `kind`, `operation`, four-station `stage`, `status`, optional `error_type`, safe attributes, `started_at` and nullable `duration_ms`. Index `(turn_id, started_at)` for ordered reads and enforce uniqueness of the owner’s operation/attempt key for replay. Store only opaque references and admissible counters. Apply the source event’s shorter retention or erasure to its span (§4). The receipt stub does not extend the life of steps that referred to cleared content. Its owner opens a span at the actual call boundary, and ends it when the attempt completes. Store `started_at` as the RFC start and compute `ended_at` from start plus recorded duration (or null while open). Each execution attempt has its own span, keyed idempotently by the durable call/attempt identity. A restart reuses that key, and a missing end remains unknown. Existing transcript `items` and native operation or audit rows can reference the span. They do not copy timings or summaries. Spans may carry typed object references: repository reference, object kind, PR or issue number, and an optional title reference. Resolve these per viewer. Admit each name, number, resolved title and count before composing the step title or summary. For example, a viewer might see “Read PR #482 in acme/click”, just “Read a pull request”, or no step if the operation itself is restricted. Derive the one-line summary from the declared operation, fixed reason and admissible fields. This keeps text deterministic and avoids retaining model prose or private resource names. Apply source and audience checks before projecting steps, counts or links. Cross-trace handoffs use links. End the asking span while waiting.

A stop targets one scoped turn and its expected revision. The panel’s stop control and the stop endpoint both use `mayStopTurn`. An agent administrator on the tenant’s current `connector_admins` allowlist can stop any turn, including one outside their conversation. Other callers must still belong to the place and have authority over every input of a coalesced turn. For a chat or timer input this means its verified originator. For a workflow firing it means the controller of that workflow at the recorded generation. Only an agent administrator can stop a non-workflow webhook event. Stopping a firing leaves the workflow definition active. Resolve the exact target and authorize again at commit, including a repeated request. Under a compare-and-set, store the first actor’s opaque principal reference, time, cause and stop key, increment the fence, close admission, and persist any cancellation or reconciliation still owed. A duplicate returns that result. A completed turn returns its actual result. A stale request cannot stop a successor. Display actor details only to authorized viewers.

For queued work, suppress dispatch. For an active model call or read, abort where supported and discard late output at the fence while settling usage. Check the fence before each new tool, handoff, write claim and send. Cancel owned queued tasks and request cancellation of accepted tasks through their existing owner. Show unconfirmed child cancellation until that owner supplies evidence. An already claimed write or send retains its original receipt and readback path. Stopping the turn never repeats or reverses it. Resumed waits, alarm retries and late task callbacks must respect the fence. Other turns and future firings remain independent.

On an accepted stop the Brain deletes the run’s non-user transcript items and clears text from pending or draft outbox rows. User messages remain in the transcript.

Both routes return the following `RunPanel`. Times are Unix milliseconds. Title, origin label, requester, repository, wait subject, stop actor, reason subject and steps depend on the viewer. A reference to the current viewer carries `ref: "self"`. The console renders it through `displayName` as “你”. [RunPanel](../../src/run-panel.ts) · [displayName](../../apps/console/src/run-status.ts)

```ts
export type Stage = "inbound" | "assistant" | "executor" | "receipt";
export type ReasonSubject = { kind: "person" | "workflow" | "authorization"; label: string; ref?: string };
export type Evidence = { kind: "repository" | "pull_request" | "issue" | "commit" | "check" | "output"; label: string; ref?: string }
  | { kind: "count"; label: string; value: number; total?: number };
export type AttemptReceipt = { channel: string; at: number } & (
  { state: "accepted" | "unconfirmed" } | { state: "refused"; reason_code: "channel_refused" }
);
type DisplayRef = {label:string; ref?:string};
export type PanelStep = {
  trace_id: string; span_id: string; stage: Stage; state: "done" | "active" | "problem";
  duration_ms: number | null; detail_hidden: boolean; evidence: Evidence[];
  title: string; summary: string | null; started_at: number; ended_at: number | null; output_ref?: string;
};
export type RunPanel = {
  turn_id: string; outcome: RunOutcome; reason_code: ReasonCode; subject: ReasonSubject | null;
  title: string | null; origin: {kind:TurnAuthority["kind"]; label:string|null; ref?:string};
  requested_by: DisplayRef | null; repository: string | null; ended_at: number | null;
  wait: {deadline_at:number|null; on:DisplayRef|null} | null;
  stopped_by: DisplayRef|null; stopped_at:number|null; merged_into:string|null;
  decided_at: number; started_at: number; revision: number; root_trace_id: string | null;
  not_reached: Stage[]; can: { stop: boolean };
  deliveries: { outbound_ref: string; receipt: AttemptReceipt | null; attempts: {
    attempt_ref: string; receipt: AttemptReceipt | null;
  }[] }[];
  steps: PanelStep[];
};
```

**Worked example · chat → task → delivered.** One turn row persists throughout. The optional reason subject is empty in this example.

| Boundary | Stored `turn_runs.outcome / reason_code` | Span evidence |
| --- | --- | --- |
| Inbox admits the input | `queued / input_queued`, revision 1 | The channel has received the input. |
| Brain claims the turn | `deciding / input_admitted`, revision 2 | Trace A records the model decision. |
| Worker accepts | `executing / task_accepted`, revision 3 | The worker trace links to the handoff. |
| Report returns and the channel accepts the reply | The report writes `deciding / task_returned`. Acceptance writes `delivered / channel_accepted`. | The receipt refers to its send attempt. |

## 4. Retention, expiry and rollout

Housekeeping deletes at most 500 turns per alarm, including each deleted turn’s spans and origin links. After a full batch it schedules the next turn-only pass in two minutes. It retains all steps of a retained turn. A turn expires 30 days after its last decision, with an exception while native work still owns it, including a pending input or delivery, an active run, task, continuation or workflow batch. After rollback to `off`, existing tables retain the same cleanup schedule.

- **Two retention boundaries.** At the existing 30-day work/text boundary, compact confirmed send and receive evidence into content-free event receipts *before* deleting terminal run/outbox detail. Keep scoped causal keys, event times, channel result, purge marker and the minimum opaque access proofs needed for current authorization. A stub expires by the earliest retention boundary or erasure of the event records supporting that send and receive. Brain currently keeps bodyless inbound identity for 365 days for deduplication and deletes terminal outbound rows at the 30-day work cutoff. The inbound rule does not grant new outbound evidence a 365-day lifetime. Creating a longer-lived final-send event and choosing its lifetime require an owner decision. Keep `answered` unemitted and defer retention changes until the owner decides the outbound-evidence lifetime. [Current housekeeping](../../src/brain/agent.ts) · [Event retention decision §6.7](https://github.com/gxcsoccer/always-on-agents/blob/1c39d0b16e188ae1108ce128031867b38cbb01d2/docs/design/reply-trace.zh-CN.md#67-保留和采样) Drop content, targets in clear text, names, resource references, step summaries and links from the stub. Detailed spans expire with their source evidence per RFC #323. The reader cannot use a transcript copy to recover expired text. In the compaction transaction, change the single run row from `delivered` to `answered` only for a matched, accepted final answer and confirmed text purge. Keep the compact run row through the second boundary. A redacted or unconfirmed delivery keeps its actual outcome. At the second boundary, purge the stubs and causal links. Continue to respect live settlements and native deduplication.
- **Operation-approval expiry.** Both timeout paths in `Requests.resume` use one guarded expiry transition. Commit the expiry and a uniquely keyed notice intent for the original authorized conversation together. Keep the original message revisions and their registry holds while the notice is pending, including retries. Release them when delivery ends and no other work needs them. Recheck the route and disclosure at delivery. If the location is no longer admissible, record suppression. An approval that already won prevents expiry. A lost send receipt triggers readback of that attempt. Repeated alarms produce at most one logical notice. The notice cannot resume or authorize the operation.
- **Migration and flags.** Add nullable references and outcome/span storage through an additive migration. Old writers can ignore it. Materialize historical facts in bounded, replayable batches only where existing receipts, waits or failures prove the result and attribution. Leave missing step times, stop actors and causal pairings absent. A bare `done` or skip count supplies no retrospective outcome. Use `RUN_OUTCOMES=off|record`, independently of workflow dispatch. An unset gate means `off`. Only `record` enables run and step capture, stop admission, approval-expiry notices and extended receipt retention. Replay identical chat, firing, stop, expiry and purge fixtures against the pre-change build and the migrated build with the gate unset and explicitly `off`. Compare tool lists, prompts, dispatch, alarms, sends, purge and model usage. Require zero new capture rows, accepted stops or expiry-notice intents. On disable, honor fences already accepted and settle existing obligations by their keys. Roll back a binary only after fenced work is quiescent.
- **Optional runner evidence.** A span may carry versioned, nullable runner-reported `passed`, `total`, progress and a scoped output reference. Validate units, ranges and provenance, authorize the output when opened, and leave unreported values absent. Self-reported progress cannot settle a turn or prove a provider write.

**Implementation order and acceptance.** First land the nine decision writers marked v1, the minimal span table and the shared read contract behind the gate. Then add the remaining evidenced outcome writers (including the distinct quiet outcome) and attributed stop, followed by retention and approval expiry, with runner evidence last. Until a writer lands, preserve the absence of evidence. Exercise every enum value, quiet vs capped work, a timer firing with unsuccessful work, merged vs replayed events, revoked authority, a delivered acknowledgement during execution, and crash/retry around each stop boundary. Next test compaction at both deadlines, earlier deletion, visibility after membership loss, and both expiry/approval race orders. Compare old and migrated flag-off fixtures, including outbound and model call counts. Add the runner-evidence fields last. This PR proposes the contracts for review. [Brain runner](../../src/brain/runner.ts) · [Workflow dispatch](../../src/brain/workflow-dispatch.ts) · [Requests](../../src/brain/requests.ts) · [Housekeeping](../../src/brain/agent.ts)

In the web conversation, a recorded turn has a status line under its message. Opening Details keeps the draft in place and reads the turn in its original scope. The panel shows the recorded outcome, available timings, permitted steps and individual delivery receipts. A related work item links to its technical trace. Stop uses the revision currently displayed and is available when the server allows it.
