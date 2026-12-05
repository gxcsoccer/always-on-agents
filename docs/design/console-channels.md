# Console channel directory and cross-place work

[简体中文](console-channels.zh-CN.md)

## What the sidebar opens

**全部工作** shows individual runs and tasks across the viewer’s places. Its badge counts outstanding decisions this person can answer. A new comment, a failed run or a long-running task can appear in the list without increasing the badge. Today the web handler serves the signed-in web member’s private work through one Brain. A task and its linked turn represent one list item. Independent firings remain separate items. [Web route](../../src/web/http.ts) · [Current work rows](../../src/web/works.ts) · [Existing list order](../../src/web/work-list.ts)

**工作流** shows standing bindings across the agent. One type filter selects all, **定时** or **事件触发**. The first label identifies a timer record and the second a team workflow. A workflow with a schedule fallback keeps its workflow kind and describes its triggers in detail. Each row shows its place, setter when visible, active/paused/stopped standing, known pause reason, available budget and last visible run. Opening a place shows the same bindings filtered to that place. Opening its last run leads to 全部工作. Timer and workflow owners retain their own detail, stop and authorization paths.

The remaining sidebar entries open Feishu groups, private conversations, GitHub, webhooks, timers and web. Slack makes private channel membership the boundary for private channel content. GitHub lets people filter the inbox by the reason a notification reached them, including a review request. For this console, the operator-approved membership and decision rules below determine which rows and counts can be shown. [Slack channel visibility](https://slack.com/help/articles/360017938993-What-is-a-channel) · [GitHub inbox filters](https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters)

## Who can open a place

Resolve the authenticated tenant, viewer and verified entries once through `connectorViewer`. Both credential paths share the same policy. Stage A of identity linking (#320) extends `resolveViewerEntries`. A linked viewer gets the union of places accessible to their verified entries. Names, email matches and a client-supplied scope cannot link identities. A current agent admin may list every place in that agent. The existing run-detail and stop checks still apply when opening a row. [Viewer resolution](../../src/connector-viewer.ts) · [Run routes](../../src/run-panel-route.ts)

| Place | Member access at read time |
| --- | --- |
| Feishu one-to-one or web-private conversation | Match its owner against the verified entries, including issuer and realm. |
| Feishu group | Check current membership of an eligible Feishu entry in this app and tenant through `standsInChat`. Unknown or unavailable evidence withholds the place. |
| GitHub repository/thread, webhook source or timer | Follow the saved binding to its owning group or person and apply that place’s rule. A repository linked to two groups gets two separately authorized placements. An unbound source stays out of member lists until an owner exists. |

Apply this check before producing names, rows, totals or a badge. A raw place ID, a previous page, an ETag and a cached membership hint confer no access. Recheck on list, detail and action. Losing membership removes the place and its children on the next read. A shared-group member may see another person’s authorized title, outcome and timing. Use a neutral kind label when the title originates in private input. Trim the reason subject, stop actor, evidence, delivery attempts and step details according to the run reader. During first dogfood other members receive no steps. Operation-only member step titles require a later review. [Group visibility](../../src/brain/workflow-console.ts) · [Run panel](../../src/run-panel.ts)

## Directory and timer index

The registry stores tenant-scoped candidate places and their owning audience, plus an agent-wide binding index keyed by `(tenant, kind, id, place)`. Index workflows using their existing workflow-to-scope entries. Index timers from their owning Brain on create, reschedule, pause, resume and stop. A binding change carries its owner revision and a stable mutation ID. The owner commits its change and a pending index update together. An alarm retries until the registry acknowledges that revision. Tombstones suppress replay of older updates. Keep candidate rows free of private titles, prompts, provider credentials and request bodies. Read visible display data from the owner in bounded batches. [Workflow directory](../../src/workflow-index.ts) · [Registry](../../src/registry.ts)

Register the place on first verified interaction or installation binding. Refresh its audience on link changes and retire it on unlink or deletion. Store reverse keys for owner entries, candidate group membership and inherited placements. A membership change invalidates candidate and badge entries. Refresh attempts and provider failures never turn cached access into permission. Membership events and verified interactions populate new candidates. A registry alarm advances a resumable historical cursor across known scopes, at most 12 owners per pass. Each owner pages its timers, workflows and recent work. Record the scan revision, repeat any changed range and publish completion per tenant. Manual recovery can restart a cursor safely. An incomplete backfill is visible to the operator.

## Cross-place order, cursor and cost

Each work owner publishes an opaque work key, owner revision, placement, coarse status, update time and optional decision addressee. A transactionally retried update closes the previous index revision. Key rows by tenant, placement and native work identity. A task linked to a recorded turn prefers the task row and stores the scoped run reference on it. The registry keeps recent revisions and tombstones for the cursor lifetime. The detail owner resolves the current public title and permissions.

`GET works?view=all` accepts channel, status and optional place filters. Match the existing eight-row default. Proposed ceilings are 20 returned rows, 64 examined candidates, eight distinct owner/audience checks, four rows per place and four concurrent lookups per request. Use a registry index for each supported filter, and batch projections within one owner. Apply membership before returning rows. Bound physical provider and Brain calls as well as candidate reads. If a budget is reached, return a shorter page and a continuation. No request enumerates every Brain.

Sort work across places by whether it was waiting on the viewer, then by update time descending, then by place and work ID ascending. Fix an index revision at first read. Bind the opaque, authenticated cursor to tenant, viewer entry-set version, filter values, snapshot and last examined key. Resume immediately before a candidate deferred by the per-place or owner limit, so a short page cannot skip it. Denied candidates may advance the cursor. Newly published work appears on refresh; current membership and decision standing are checked on every page. Expire cursors after 15 minutes and offer a fresh first page.

For the badge, scan the indexed open decisions addressed to the viewer’s entries. Count distinct work keys only after verifying the owner’s current decision, place permission and answerability. A group member, subscriber or admin receives a count only when a decision names one of their own entries. Use the same bounded page budget. Return the exact count on completion and `100+` once 100 distinct visible items have been verified. If a bounded pass cannot prove the count, return `pending` and omit the number. A resumable background pass may finish it. Bind any completed result to the membership/decision revisions and conservatively hide it while refreshing an unverifiable group. Reading the list leaves decisions open. Answering, cancelling or expiry removes a decision through its native owner.

## Read contracts and rollout

Both `/v1/web/agents/{agent}/…` with a web session and `/v1/agents/{agent}/…` with Bearer credentials expose `GET places`, `GET bindings?kind=&place=`, `GET works?view=all&channel=&status=&place=` and `GET works/badge`. List routes use `Page<T>` and accept an opaque cursor. Omit unused filters. IDs refer to this agent. Keep existing `works?page=…`, workflow detail and kind-specific stop clients working. A missing or hidden run reference is null. [Scoped run reference](../../src/run-panel.ts) · [Workflow API](../../src/workflow-api.ts)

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

After architecture and backend approval, enable a per-agent directory flag in shadow mode. Build and backfill from native state. Compare sampled rows against current owner reads and inspect replay lag, calls per page, duplicate keys, badge drift and inaccessible rows. Enable the directory and read routes for the test tenant, then the sidebar for its members. Verify owner-only DMs, revoked group membership, inherited visibility, linked identities, an unaddressed admin, concurrent pagination and repeated timer updates. With the flag off, preserve the existing responses, status codes, headers, body bytes and calls on existing routes. New routes remain unavailable. Rollback switches the UI and readers back together. Keep index capture independently stoppable and avoid changing timers, workflow execution or pending decisions through this rollout.
