# Console channel directory and cross-place work

[简体中文](console-channels.zh-CN.md)

## What the sidebar opens

Workflow, work detail and settings links can be opened directly or refreshed. The browser and Worker use the [same page routes](../../src/web/console-routes.ts). The page loads its data under the current viewer’s session.

The live-membership pilot supports Feishu groups of up to **100 members**. Larger groups are omitted from the sidebar, 全部工作 and the badge even for their members. The sidebar shows every pilot viewer the same fixed line, 「部分大群暂不在这里显示」 (“Some large groups are omitted here”). It appears even when the viewer belongs to no such group and carries no group name, ID or count.

**全部工作** shows individual runs and tasks across the viewer’s places. Its badge counts outstanding decisions this person can answer. A new comment, a failed run or a long-running task can appear in the list without increasing the badge. Today the web handler serves the signed-in web member’s private work through one Brain. A task and its linked turn represent one list item. Independent firings remain separate items. [Web route](../../src/web/http.ts) · [Current work rows](../../src/web/works.ts) · [Existing list order](../../src/web/work-list.ts)

Each allowed work row may show the requester and a short reason. The viewer sees “你” for their own requests. A group peer’s name comes from the same scoped display-name lookup as group messages. Scheduled, ambiguous and unresolved requesters have a null label. The reason comes from the recorded outcome and its approved reason code. Missing or unrecognised pairs have a null reason.

**工作流** shows standing bindings across the agent. One type filter selects all, **定时** or **事件触发**. The first label identifies a timer record and the second a team workflow. A workflow with a schedule fallback keeps its workflow kind and describes its triggers in detail. Each row shows its place, setter when visible, active/paused/stopped standing, known pause reason, available budget and last visible run. Opening a place shows the same bindings filtered to that place. Selecting a visible run reference opens its detail panel in place. Timer and workflow owners retain their own detail, stop and authorization paths.

The remaining sidebar entries open Feishu groups, private conversations, GitHub, webhooks and web. Slack makes private channel membership the boundary for private channel content. GitHub lets people filter the inbox by the reason a notification reached them, including a review request. For this console, the operator-approved membership and decision rules below determine which rows and counts can be shown. [Slack channel visibility](https://slack.com/help/articles/360017938993-What-is-a-channel) · [GitHub inbox filters](https://docs.github.com/en/subscriptions-and-notifications/reference/inbox-filters)

## Who can open a place

Both routes resolve the tenant, agent and primary authenticated entry through `connectorViewer`. A web session can also use its verified identity link. A Bearer request uses the single entry attested by its trusted backend. Place access determines which IDs, names, rows, references, counts and badges can leave the server. An agent admin can discover this agent’s group-owned sources and bindings and the admin’s own private conversation. Other people’s one-to-one Feishu and web conversations and everything that would identify their existence stay outside even the admin directory. A separately known run still uses its existing detail and stop authorization. [Viewer resolution](../../src/connector-viewer.ts) · [Run routes](../../src/run-panel-route.ts)

| Place | Read condition |
| --- | --- |
| Web-private or Feishu one-to-one | Match the primary entry’s issuer, realm and subject to the owner and channel. Stage A of identity linking unions eligible groups, sources and bindings. The linked counterpart’s private chat, work, runs, titles, source names, IDs and badge contributions remain invisible until a separately approved stage B. [Identity linking RFC](https://github.com/gxcsoccer/always-on-agents/issues/320) |
| Feishu group | A member needs live positive `standsInChat` evidence for an eligible entry in this app and tenant. The agent’s verified admin role permits group directory access. Unknown membership for a membership-based read hides the entire group, its children and their contributions to every count. |
| GitHub or webhook source, timer or workflow binding | Check its owning group or private entry, including the private-channel restriction for admins. A repository bound to two groups has two separately authorized placements. Omit unowned or unresolved placements. Timers inherit their originating place. |

Membership is live and uncached across requests. A leave takes effect on the next read. During a read, collect owner projections first, reuse one final membership verdict per audience within that request, then compare the observed membership and link generations just before serializing. Discard affected projections and counts if a change arrives in flight. If a leave occurs after the final live check and before its event is observed, the in-flight response can reflect that check. The next request checks again. A future cache would extend this window by its TTL and needs a separate decision. New members enter the reverse index through a membership event or their own verified interaction. [Membership reader](../../src/connectors/feishu-docs.ts)

The two group-page links read `workflows?place=<handle>` and `works?view=all&place=<handle>`. Each returns 200 with an empty `items` array for an admitted group with no rows. Both return the same private 404 for an invented, foreign or revoked handle. The workflow link returns the existing native workflow rows and uses a viewer- and place-bound cursor. Timers remain available through `bindings`.

A successful `bindings?place=` read includes the verified `place` next to `items`, including when the list is empty. The console uses that response to open a place from any directory page.

The scoped resolver for `bindings?place=`, `works?place=`, new detail lookups and stale cursors uses one viewer-scoped lookup and one opaque miss response, HTTP 404 with `{"error":"unavailable"}`, identical headers and no cache validator. Unknown, hidden, revoked and expired handles follow the same miss path without an existence lookup, provider call keyed by the submitted ID, redirect or diagnostic. Resolve final membership by authorized candidate audience, independently of guessed IDs. On a stale cursor the UI offers a fresh first page. Test status, response bytes, call trace and latency distributions for a real hidden ID and an invented ID. Existing direct routes keep their own contracts.

Shared-group members may see another person’s authorized public title, outcome and timing. Use a neutral kind for titles derived from private input. Preserve run-panel trimming for reason subject, stop actor, evidence, delivery attempts and steps. During first dogfood, other members receive no steps. [Workflow visibility](../../src/brain/workflow-console.ts) · [Run panel](../../src/run-panel.ts)

## Directory and work indexes

The registry stores tenant-scoped candidate places, owning audiences and an agent-wide binding index keyed by `(tenant, kind, id, place)`. Workflows reuse their workflow-to-scope entries. Timer owners publish creation, rescheduling, pause, resume and stop. Each owner commits its mutation and a pending update together with a stable mutation ID and a monotonic revision. An alarm retries to acknowledgement. Tombstones reject older replay. Candidates contain no private titles, prompts, credentials or request bodies. Fetch approved display fields in batches from their owner. [Workflow directory](../../src/workflow-index.ts) · [Registry](../../src/registry.ts)

Register a place on verified activity or installation. Maintain reverse keys by eligible person, group audience and inherited placement. Admin group access uses a separate group-only reverse set. Unlinking or leaving invalidates the relevant entries and generation. A resumable alarm backfills at most 12 owners per pass, repeats ranges changed during scanning, and reports per-tenant completion and replay lag.

Stage 2 adds work keys, owner revisions, place, source, coarse status, update time and decision addressees. A task and its linked turn share one row and scoped run reference. Distinct firings keep distinct keys. Merge postings only from the viewer’s admitted reverse sets under the private-channel rules. Authorize candidate audiences before inspecting their work keys. Never scan the tenant feed and discard hidden activity. A new hidden item consumes zero candidate slots, changes no cursor position and cannot shorten a page or manufacture an empty continuation. If membership cannot be established, omit that audience and all derived counts. A page delayed by quota uses an activity-independent retry response, without a partial list or a candidate-derived continuation.

## Read budgets and paging

Both directory limits return HTTP 429 and `Retry-After: 10`. A refusal at admission returns `{"error":"directory_viewer_quota"}`. The console may continue displaying the same viewer’s last successful places page for the same workspace and query for up to five minutes, measured conservatively from the start of that successful read. The deadline clears the retained names automatically, including when no further request is made. A quota response never extends it. This is a display deadline. The pilot checks membership live on every admitted read and gives a previous proof no validity for a new read. A provider throttle or exhausted proof budget returns `{"error":"directory_proof_limited"}` and clears the list. A change of viewer, sign-in session or page, or any other error, including HTTP 401, 403 or 404, also clears it. Binding titles and rows clear on any error. A partial success replaces the list with the newly verified rows.

These are proposed dogfood ceilings per HTTP request, including its internal retries. The list default is eight rows. Concurrency is four at most and a work page includes at most four rows per place. Each route batches owner reads. No request walks all Brains.

| Route | Returned rows | Visible candidate keys | Distinct live group checks | Physical Feishu calls | Brain batch calls |
| --- | ---: | ---: | ---: | ---: | ---: |
| `places` | 20 | 32 | 2 | 6 reads + 1 token | 4 |
| `bindings` | 20 | 48 | 2 | 6 reads + 1 token | 6 |
| `works?view=all` | 20 | 64 | 4 | 12 | 8 |
| `works/badge` | 1 result | 64 | 2 | 6 | 4 |

A one-page proof usually takes three IM calls. Today `personInChat` can read 50 pages and restart from the beginning once on token expiry, so a single check may cost roughly 104 calls including chat facts. Pass the same request budget from `standsInChat` through `chatFactsFor`, `personInChat` and their HTTP and token helpers. Atomically reserve each physical request before dispatch, including the parallel chat-facts pair, extra member pages, token acquisition and the token-expiry retry. A retry receives the remaining budget. Exhaustion returns unknown. A request reuses a verdict only within that request.

The pilot supports membership proofs for groups of at most 100 people (one complete member-list page). In the pilot, `personInChat` reads at most one member page per attempt. If the page says there are more members or cannot certify completeness, return unknown for this group and its children, including counts. This applies equally to a viewer found on the first page. Feishu’s `is_in_chat` checks the identity represented by the access token. With this connector’s tenant token it proves bot presence. The member-list API accepts a page size up to 100. Larger groups require a separately reviewed proof or rollout change. [Chat information](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get.md) · [Bot membership](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/is_in_chat.md) · [Group members](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get.md)

Size the pilot for **two concurrent enrolled viewers per app and tenant**, across web and Bearer. Allow each 20 route starts per rolling minute with up to six per rolling second, plus a physical budget of 48 calls per rolling minute across tabs and background work. With a cached token, opening the four surfaces costs at most 6 + 6 + 12 + 6 = 30. A further work page and a badge refresh use at most 12 + 6, totaling 48. Two viewers use at most 96 of the console’s 100 calls/minute. One shared scheduler paces all underlying calls to five per rolling second, including the initial two opens. With a cached token those opens need at most 60 calls, about 12 seconds of service time. A token acquisition also consumes a slot in the shared per-second and per-minute limits. Queue admitted opens and draw each surface as it resolves. Coalesce duplicate tab loads and badge refreshes. Extra navigation or background retries consume the remaining allowance and may be deferred. Use no cross-request membership cache. The app/tenant aggregate limiter runs across viewers and workers and is lowered to any smaller assigned quota. Feishu documents 1,000/minute and 50/second for each of the three IM endpoints. The aggregate console cap consumes at most one tenth of either published limit even if every call hits the same endpoint. Confirm assigned endpoint quotas and background use before rollout. Ordinary bot replies, message reads and card updates use different endpoints. Honor provider backoff and charge auth requests to their own quota. Rate-limited reads use 429 with a fixed retry interval of 10 seconds. [Feishu request paths](../../src/connectors/feishu-api.ts) · [Chat information](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat/get.md) · [Bot membership](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/is_in_chat.md) · [Group members](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/chat-members/get.md)

Order by snapshot waiting-on-viewer first, update time descending, then place and work ID ascending. Pin the order on page one. A decision resolved between pages stays in its snapshot position with its current standing and answerability. New items enter on refresh. A random server-side cursor handle contains no client-visible keys. Bind server state to tenant, agent, primary viewer, link generation, filters, snapshot and next eligible position. Revisit an eligible row deferred at a per-place limit on a later page. Expire after 15 minutes. A change of linked identity generation, eviction or expiry uses the common miss and a fresh page one. Bound historical storage per authorized audience to 4,096 old revisions/tombstones and per viewer to eight active cursors; prune at 15 minutes or either cap, invalidating the oldest affected snapshot before dropping a required revision. A burst in an unrelated private audience cannot evict this viewer’s cursor.

Count only distinct decisions addressed to this viewer that the owner still allows them to answer in a visible place. Omit counterpart-private decisions at stage A. Reading does not clear a decision. Answer, cancellation or expiry updates the decision owner. Return the exact count when proven or `100+` after 100 verified visible decisions. Poll once on opening and at most once every 60 seconds while visible. Coalesce invalidations and requests by viewer and generation. A `pending` computation may advance every 10 seconds up to 60 seconds within the same quotas. Check counted audiences live before publishing. If quota, membership or expiry prevents proof, discard partial/old numbers and omit the badge until the next scheduled computation. A membership or identity change invalidates any result. Only the current web-private `attentionFor` count is rendered through stage 2 shadow. Stage 2 read switches once to the server badge, including its pending/empty state. Rollback restores the legacy single source. [Current badge calculation](../../apps/console/src/main.tsx) · [Attention rule](../../apps/console/src/work.ts)

## Recent channels and search

The `places` endpoint accepts two additional views on the existing web and Bearer routes. Omit `view` to use the original page contract.

- `view=recent&limit=2` returns a `channels` array in the order `feishu_group`, `feishu_dm`, `github`, `webhook`, `web`. Each bucket contains `channel`, `items` and `total`. The web conversation is named 对话. The default and maximum are two items per channel. Recent native places use the viewer's own verified activity or join time, including their linked identity for groups. Activity by other members cannot reorder that viewer's candidates. Tied or unknown times use the stable place key. Repository placements use their verified binding time. Only locations rechecked in this request appear. A busy workspace may have newer locations beyond the request's proof window.
- For each private channel, the primary identity has at most one canonical placement. The owner and origin together identify that placement. Its verified presence gives an exact total of zero or one. Webhooks return zero while they lack a verified owner. Group and GitHub totals are always null. The console can show “All conversations” for these channels without disclosing the number of unverified candidates.
- `view=search&channel=github&q=report&limit=8` searches verified display names by literal case-insensitive substring. Omit the channel to search all five. The query may be empty and is limited to 100 Unicode code points after trimming, NFC normalization and lowercasing, with 8 results by default and a maximum of 20. Results contain `items`, `canContinue`, `notices` and an optional `nextCursor` for additional matches already proven visible. Use that cursor with the same filters. An explicit `continue=1` without a cursor advances a private search position for the same query by one bounded window. It starts a fresh proof for the rows it displays. Replace the previous result on each response. For an unfiltered, group or GitHub search, `canContinue` is always true, even when empty. For other channels it is false. A hidden match has the same empty result, notice and flags as an absent match.
- Each request shares the existing two group checks, six reads and one token reservation. A linked web identity's precheck uses the same allowance. Positive proofs and display names are never cached across requests. Foreign, stale, expired or filter-mismatched cursors receive the same 404. The large-group message comes exclusively from `notices`.

Both new views select groups only from verified participation of the viewer or their linked chat identity. Admin-only discovery could let an unrelated group displace a visible result, so it remains available only in the legacy directory. On the first read after a viewer loses access to a group they recently used, that group can still occupy one of the two live proof slots (one for a linked viewer). That response can contain one fewer visible row, reflecting only the viewer’s own past participation. The same reduction can recur if the stale participation is still present when a ten-minute denial expires or is evicted. Activity by other members cannot move a group ahead of the viewer’s groups.

Both new views remember a definitive denial, oversized group or absent bot for up to ten minutes per primary viewer, linked identity generation and role. They keep up to 128 denials per primary viewer. Other viewers’ reads and third-party messages or membership events cannot change these exclusions. A verified return by the same identity clears its denial when the registry receives the newer participation record. Repeated messages from the same person in a place are coalesced for five minutes before publication. A provider failure returns `incomplete: true` with any rows proved visible in this request. Search saves a retry for that group. After two consecutive unknown results, explicit continuation advances beyond it. After two consecutive unknown results for the same viewer and place in recent reads, that place yields its recent slot for up to ten minutes. Recent reads continue to report `incomplete: true` during this period. Search can still prove the place. A definitive proof or a newer indexed presence of the same identity clears the cooldown. The registry keeps up to 128 uncertainty records per primary viewer, scoped to the linked generation and role separately from denials. Continuing a search with candidates performs provider reads, whereas a finished search performs none. Response latency can distinguish these conditions.

For a stale participation record of the viewer or their linked identity, `incomplete: true` distinguishes an inconclusive proof from a definitive denial. This distinction is independent of the search text and may recur when a cooldown expires. It concerns only that viewer’s past participation. If a cooled place stops being a candidate, recent may keep reporting the partial-list indicator for the remainder of its ten-minute cooldown.

## After the pilot

General availability requires a membership proof that covers groups larger than one page without a provider round trip on every request. The proposed direction is an index fed by the provider’s join and leave events. Consult it first, apply a leave event immediately and check live only when an entry is missing or older than the agreed freshness bound. Five minutes is a proposed upper bound for review, including how to recover missed events. The pilot keeps its live checks. Before widening it, design and review how this removes the two-viewer and 100-member limits and the current cost of up to 30 provider calls per viewer on open (about 12 seconds to serve two simultaneous opens).

## Read contracts and rollout

Apply the same ≤100-member Feishu group limit to membership-based directory, binding, work and badge reads. The sidebar and cross-place results omit larger groups and their children even for members. The sidebar renders the fixed pilot notice from the rollout flag alone. Test identical notice text and presence for viewers with zero, one and several large groups before enabling either read switch.

Both `/v1/web/agents/{agent}/…` and `/v1/agents/{agent}/…` share these contracts. List routes accept an opaque cursor and optional filters. `GET bindings` accepts kind and place. `GET works?view=all` accepts channel, status and place. A timer is a work source and binding kind. The only sidebar destination for definitions is 工作流. `Person.ref` is an optional opaque internal route handle scoped to this viewer, omitted when no target is available. It never carries a provider ID. Timer budget is optional. A visible last run exposes outcome and time in the binding list even without a detail link. Hidden or absent last-run metadata yields null for the whole summary. Pause-reason fields follow the native viewer projection, including the restricted delivery notice. For a group member who does not own the revoked grant, omit the whole authorization object, both `id` and `member`. The existing native admin or matching grant-owner projection applies within authorized places. [Native projection](../../src/brain/workflow-console.ts) [Native workflow type](../../src/workflow-types.ts) · [Scoped run reference](../../src/run-panel.ts)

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
type Page<T> = { items: T[]; nextCursor?: string; incomplete?: true }
type PlacesPage = Page<Place> & { notices?: ["large_groups_omitted"] }
type Badge = { count: number } | { atLeast: 100 } | { pending: true }
```

Every pilot places response includes the notice code `large_groups_omitted`. The console renders the fixed wording. Final pages omit `nextCursor`, matching the workflow list.

The directory foundation accepts a per-agent JSON binding, for example `CONSOLE_CHANNEL_DIRECTORY={"pilot-agent":{"mode":"shadow","viewers":[]}}`. Unset or `off` disables it. Shadow captures verified native places and binding revisions and backfills up to twelve owners per registry alarm. Builds follow native mutations after the initial pass, with a weekly repair scan. Repeated activity from the same person in the same conversation is coalesced for five minutes. The internal `directoryProgress(agent)` RPC reports remaining owners, last acknowledgement and the last observed replay lag in milliseconds. Read mode exposes `places` and `bindings` to up to two enrolled primary entries or their verified web counterparts. Bearer presents its single attested entry. Each `places` page carries the notice code, including empty and incomplete pages. Set `callsPerMinute` and `callsPerSecond` in the pilot configuration to lower the shared provider allowance. A ten-minute exclusion can skip a group previously proven oversized or without the bot. Membership and bot events clear the exclusion. An empty capped first page resumes internally on refresh. An empty capped cursor page returns a continuation for the same snapshot. Generic webhooks currently have no verified owner record and are omitted.

After backend and console architecture approval, roll out two per-agent switches independently.

1. `CONSOLE_CHANNEL_DIRECTORY=off|shadow|read` covers directory and binding capture, backfill, then `GET places`, `GET bindings` and their sidebar. Shadow compares native rows, replay lag and permission decisions with no public routes or UI change.
2. After stage 1 shadow review and directory read, `CONSOLE_CROSS_PLACE_WORKS=off|shadow|read` enables work-key publication in shadow, then `works?view=all` and `works/badge` plus the UI read switch. Compare visible rows, duplicates, exact badges, membership churn, cost and provider throttling before promotion. Disable stage 2 reads before stage 1. Capture may stop separately within either stage. Both flags off preserve the existing status, headers, body bytes and calls; new routes are unavailable.

Acceptance includes web and Bearer parity, unrelated admin DMs and linked counterpart privacy including IDs and badge counts, an unknown group with inherited children, group leave during a read, cursor reset after unlink, and stable order under changing waits or revision caps. Add an unrelated busy private audience and compare the visible page sequence, badge and response call counts. Exercise 200 candidate groups, group sizes 100 and 101, token expiry on the last permitted call, repeated initial loads and polling with two simultaneous viewers. Measure real provider-call counts, first-paint timing and that a third viewer consumes no pilot quota. Replay timer updates and verify rollout/rollback against current web-private results.

For each admitted group message, the API returns a human sender’s display name in `senderName`, falling back to `群成员` if the directory lookup is unavailable. Each page proves current group membership before it looks up its senders. Successful names are cached for five minutes per tenant, app, organization and sender. A delivered report can include `triggerLabel` when its binding is visible to this viewer. A group timer uses `定时任务触发`.

The scoped bindings response includes `place.groupMessages: true` when the viewer can open group history. Without it, the group opens its bindings. If an older message cursor expires, the console checks the latest page and offers a way back. Each history page spends its repository checks on the reports and reply roots that page needs.
