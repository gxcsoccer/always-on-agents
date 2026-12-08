# Operations

**English** | [简体中文](operations.zh-CN.md)

## Deploying

`PUBLIC_AUTH_CARD` defaults to `off`. Set it to `on` for GitHub personal authorization only after verifying private delivery refusals, public card receipts and signed code replies with an out-of-range test user in both a group and a topic. Verify that a second participant cannot complete the binding for the asker. Switching it back to `off` stops new cards and attempts. Claims already committed by the Brain finish normally. New replies to inactive cards follow the ordinary chat route. A restart before the request is claimed leaves the asker free to resend the code or consent again.

Opening a public card reserves no slot. Each verified GitHub account can wait for consent once per card. Signing in again on that card replaces its previous unconfirmed page. Consent expires after five minutes, with up to eight accounts waiting per card and 96 slots across an asker’s cards. If the Feishu name lookup fails, opening the card again retries it immediately.

For an existing Worker, use the [GitHub declaration and team workflow rollout runbook](deploy/connector-workflow-rollout.md) to change flags, verify a stage and roll it back.

You need a Cloudflare account on the Workers Paid plan (Durable Objects and Containers) with R2 enabled, and a Docker-compatible runtime on the machine you deploy from: `wrangler deploy` builds the sandbox image.

```bash
pnpm install
pnpm exec wrangler login
pnpm exec wrangler r2 bucket create always-on-agent-checkpoints

pnpm exec wrangler secret put OPENAI_API_KEY
pnpm exec wrangler secret put ADMIN_KEY          # a long random string

pnpm run deploy
```

The Worker is served at `https://always-on-agent.<your-subdomain>.workers.dev`. To serve it from your own domain as well, add a route to `wrangler.jsonc` (an example is there, commented out) or deploy with `--domain agent.example.com`.

Then create a tenant (see below) and connect something to it: [Connectors](connectors.md).

Cloudflare normally gives active Durable Objects up to five minutes to adopt deployed code. Runs resume from their transcripts and sandbox tasks keep their containers. The following handoff applies to the Feishu long connection. [Cloudflare code updates](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/)

After each deploy, use the admin key to read `GET /v1/admin/registry/status` and, for each Feishu long connection in use, `GET /v1/admin/feishu-links/:app_id`. Compare each response’s `version` with the deployed version ID printed by Wrangler. Wait until the Registry and the links all match before checking a switch change or asking anyone to test. A `null` version means the object has no version metadata.

After a forward deploy, the minute cron passes the running Worker's version to each registered link. Reading `GET /v1/admin/feishu-links/:app_id` or registering that app also passes it. A link on earlier code schedules its handoff within 100 ms of a newer hint. It waits for active frames, multipart messages and deferred card work to finish, checking every 500 ms. If they still have not finished after ten seconds, the link abandons that handoff and lets Cloudflare apply the deployment. On an idle link it persists a wakeup 500 ms ahead, closes the socket and resets. Feishu discovery, the handshake and platform scheduling add to the outage. In a quiet deployment detection can take a full cron interval. Check that the link also reports `connected: true`.

Only a distinct ID with a later upload timestamp can trigger a handoff. The link remembers the newest timestamp across restarts, so repeated hints cannot continually disconnect it. The timestamp describes the uploaded build. Cloudflare controls actual version assignment during gradual rollout or rollback. A rollback to an older build, missing metadata, and the first upgrade from code without this handoff can take the platform's usual five minutes. [Version metadata](https://developers.cloudflare.com/workers/runtime-apis/bindings/version-metadata/)

Ordinary events can be redelivered. A card click is a synchronous callback with a three-second response window and no automatic retry. If filing takes over two seconds, the user sees a pending notice asking them to press again if the conversation never confirms the result. Filing continues, and a planned handoff waits for it. Cloudflare can still terminate the instance independently. If that interrupts filing, the user may need to press again. A replay of the same approval event ID is deduplicated in the Brain inbox. [Feishu callback semantics](https://open.feishu.cn/document/event-subscription-guide/callback-subscription/callback-overview)

**Moving to the version in which requests wait.** Before it, a person who authorised reading their Feishu documents was told to send their request again; from it on, the request is kept and carried on (see [Connectors](connectors.md)). Someone who is in the middle of authorising when this version is deployed holds a card from the old one. That card still works and the token is stored, but the request made before the deploy was never kept, so it is not carried on. The page they land on says so for every case: a request that is waiting is carried on, and if nothing arrives within a few minutes they should ask again. An invitation from the old version that had not been delivered when this version is deployed is not sent by anything any more: it lapses within its ten minutes, and the person has to ask again. Nothing needs doing by hand. Messages that were already being retried at that moment are treated as possibly delivered: they are not given a fresh hour in which to be repeated.

## Configuration

Plain variables are in `wrangler.jsonc`; secrets are set with `wrangler secret put` (or in `.dev.vars` for local development; see `.dev.vars.example`).

| Name | Kind | Purpose |
|---|---|---|
| `OPENAI_BASE_URL` | variable | Where the Brain's model calls go, and the only origin the sandbox proxy lets model traffic reach. The sandboxed agent itself is started with its built-in OpenAI provider and is not told this address, so for now leave it at OpenAI's API: pointing it elsewhere keeps chat working and breaks sandbox tasks. |
| `BRAIN_MODEL` | variable | The model the Brain uses. |
| `WORKER_MODEL` | variable | The model the sandboxed agent uses. It is the only model the sandbox may call. |
| `OPENAI_API_KEY` | secret, required | The key for that service. It never enters a container; the outbound proxy adds it. |
| `ADMIN_KEY` | secret, required | Guards the admin API. |
| `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` | secret | The GitHub App the agent acts as. With these, tokens are issued per installation and repository. |
| `GITHUB_WEBHOOK_SECRET` | secret | The App's webhook secret. |
| `GITHUB_FEISHU_PR_REVIEWS` | Variable | Set to `1` to let an explicit Feishu review request publish one GitHub App `COMMENT` on its PR. Off by default. Requires `GITHUB_BOT_HANDLE` and repository Pull requests write permission. |
| `GITHUB_AUTO_REVIEW` | var | `on`: a pull request that is opened or pushed to is reviewed by itself (each review is a piece of sandbox work, and counts against the scope's daily allowance). Unset or anything else: only when someone asks the agent in the pull request (by mentioning it in a comment there). **This changed: before, pull requests were always reviewed by themselves; a deployment that wants that again sets `on`.** Turned off, word of pull requests that already waits is dropped the next time it would be taken up. Known limits while it is `on` (see #110): GitHub's clock is in seconds, so a pull request closed and reopened within one second with no push after is not reviewed until the next push, and of two pushes within one second delivered out of order the earlier may be the one reviewed; and a push delivered again across the upgrade to this version can be reviewed a second time. |
| `GITHUB_BOT_HANDLE` | secret | The agent's account name on GitHub (an App's slug). How people address it. |
| `GITHUB_BOT_EMAIL` | secret | The address sandbox commits are made under. |
| `GITHUB_TOKEN` | secret | One token for every repository, used only when no App is configured. Local development only. |
| `PUBLIC_ORIGIN` | secret or variable | Where the deployment is reached from outside, such as `https://agent.example.com`. Needed for reading people's Feishu documents: it is where Feishu sends them back after they authorise. |
| `GRANTS_KEY` | secret | Seals the tokens people's authorisations produce. 32 or more random characters. Changing it makes every stored authorisation unreadable, and people are invited to authorise again. |
| `CONSOLE_TIMER_STOP` | variable | Optional, off by default. List the tenant IDs allowed to stop timers from the web console, separated by commas or spaces. For all other tenants timer details report `can.stop: false` and the stop route returns 404. |
| `CONNECTORS_OFF` | var | Optional. Connectors turned off, by name, separated by commas or spaces (e.g. `doubao`). One turned off is offered to nobody: its tools, and a worker that works through them, are not given to the model. It is checked again whenever tools are put before the model or a call is taken up, so a message that came in while it was on is not served by it once it is off. Work already handed to it, and requests already kept for it, are carried through to their end as before: a result that comes back is still delivered. Its routes under `/v1/<name>/` answer 404, its upkeep does not run (a long connection that was open is closed and waits, and connects again by itself once the connector is on), and what it brought in that still waits is dropped when it would be taken up. Requests already waiting on it end as they would (out of time, the person told so). Unset: every connector is on. To turn one back on, take its name out and deploy. |
| `GATE_HOLD_PATTERN` | secret or variable | Optional regular expression for shell commands inside the sandbox that a person must approve. Default: none. |

`FOLLOW_UPS` is no longer read: following up on a kept answer has been retired. A deployment that set it as a secret can delete it with `wrangler secret delete FOLLOW_UPS`.

The sandboxed coding agent and its version are fixed in the `Dockerfile`.

With Feishu PR reviews enabled, one request can cover several open, merged or closed PRs. The sandbox uses the base and head returned by GitHub. Each published review is a `COMMENT` on that head. The agent can acknowledge the start in Feishu. After the reviews finish, Feishu sends one combined receipt and labels merged or closed reviews for follow-up.

Review coverage measures whether the sandbox read every changed file and hunk. The summary lists unavailable tests or builds separately. If part of the diff was unread, the App can publish verified findings with the reviewer's reason quoted at the start of the COMMENT. The Feishu receipt marks that review as partial.

For a bare number such as `#63`, the agent checks recent visible repository references, the requester's own messages in the same conversation over the past day, and verified chat bindings. If the repository is ambiguous, the requester can reply to the question with `owner/repo`, or supply it as the next message within ten minutes. The original request and that answer are both checked before publication.

## Web workbench pilot

Create a Web application client in Google Auth Platform. Register the full user-facing origin (for example `https://agent.example.com`) under authorized JavaScript origins. For local use, also register `http://localhost:8787`. The sign-in popup uses a Google ID credential and requires only the public client ID.

Set `WEB_GOOGLE_CLIENT_ID` and the deployment's `PUBLIC_ORIGIN` on the Worker. The normal `pnpm run deploy` includes the web assets. For local use set both variables in `.dev.vars`, use the localhost origin, and run `pnpm dev --port 8787`.

Use the admin credential to issue a first-owner invitation for an existing tenant with no owner. Share the returned link privately with the designated Gmail recipient. It expires in seven days. Reissuing it invalidates earlier unclaimed invitations for that tenant. The recipient signs in with Google and accepts the invitation, then can chat, quote a reply, and reopen the conversation at `/a/<tenant ID>`.

```bash
curl --fail-with-body -X POST "$PUBLIC_ORIGIN/v1/admin/tenants/$TENANT_ID/web-owner-invitation" \
  -H "Authorization: Bearer $ADMIN_KEY" -H "Content-Type: application/json" \
  --data "$(jq -n --arg email "$OWNER_GMAIL" '{email: $email}')"
```

### Invite a tester

An owner or administrator opens Settings → Members (`/a/<tenant ID>/settings/members`) and expands the inline invitation form to add a Gmail address, with the ordinary member role selected by default. Share the workbench link or the homepage with the recipient. On Google sign-in, the Worker matches the verified email against pending invitations and binds membership to the Google subject ID. A pending invitation lasts seven days and can be withdrawn. The same address can join multiple agents. Matching ignores case and preserves dots and plus tags. The workbench does not send email.

The members page supports role changes and removal. Administrators can manage ordinary members and invite administrators. Only the owner can demote or remove an administrator. The owner is protected. Removal takes effect on the next read or write, including in an already-open session. Each member has their own private web conversation. First-owner claims still require their dedicated link. Uninvited Google accounts are denied sign-in. With basic Sign in with Google, the workbench maintains the invitation list. [Google audience settings](https://support.google.com/cloud/answer/15549945)

Operators can authenticate with the admin credential and use `GET /v1/admin/tenants/:id/web-members` to list active and pending entries, or POST JSON to the same endpoint. For example, `{"action":"invite","email":"tester@gmail.com","role":"member"}` adds a pending invitation. Use `cancel`, `remove`, or `role` with the current entry's `id` to withdraw, remove or change a role. Role changes also take `role` (`member` or `admin`). Reload the directory on a conflict.

### Follow work from the web

Ask the agent to hand a task to the cloud sandbox, then open **查看** below the message. Reopen the same work later from the sidebar or **全部工作**. Expand a group of progress updates to inspect an individual step. On narrow screens, switch between **过程**, **工作台** and **链路** above the report. Add instructions at the bottom of the process pane while the sandbox is working. When a decision appears, review the operation, select A or B and press Enter to confirm, or use the buttons. The process records submission and the subsequent outcome separately. Each member can reopen only the work they requested in their own web conversation.

### Agent APIs in a browser session

The console uses same-origin requests under `/v1/web/agents/{agent}`. The browser sends its existing `__Host-aoa-session` HttpOnly cookie. The server verifies the session and current membership for this agent. Its viewer entry is `{issuer: "web", realm: agent, subject: web_accounts.person}`, the same stable `web/<uuid>` used by the private web conversation. This exact entry can be on the tenant's `connector_admins` allowlist to receive the agent-admin view. Web directory roles only govern the member directory.

| Resource relative to the agent | Methods |
| --- | --- |
| `connectors/github/readiness` | GET, optionally with `?repository=owner/repo` |
| `connectors/github/authorizations`, `connectors/github/authorizations/{id}` | GET list or detail, DELETE a grant the viewer owns |
| `workflows`, `workflows/{id}`, `workflows/{id}/stop` | GET list or detail, POST to stop |
| `runs/{id}?scope=…`, `runs/{id}/stop?scope=…` | GET a recorded run, POST to stop with a positive `expected_revision` |

A web entry and a Feishu entry have separate ownership today. An ordinary unlinked web member sees an empty GitHub authorization list and gets 404 for resources requiring Feishu membership. An allowlisted web admin can inspect tenant grant details, including the holder and provider login. Revocation still requires ownership of that grant.

GitHub authorization detail includes `recentUses: [{at, run: {scope, turn_id}}]`. The first confirmed personal GitHub request in a turn records it once. Coverage includes business reads and confirmed ticketed writes. Up to 20 distinct turns from the current authorization are retained for 30 days. Opening the detail checks each run against its current audience. Unrecorded, purged and inaccessible runs do not appear. There is no historical backfill.

A timer detail at `workflows/{detailRef}` includes `recentRuns`, newest firing first. It considers the last 20 recorded firings for that timer in its original session. Firings that shared a turn appear once. Each row contains `at`, `outcome` and either a native `run: {scope, turn_id}` or `run: null`. An ordinary firing can have an outcome without a panel link. A turn shared with another audience is omitted. With no retained records the array is empty. List rows still carry only `lastRun`.

The console opens a timer alongside the workflow list. Its repository actions follow the viewer-specific next step. A firing with a run reference opens its run details. A visible source conversation has a return link in the footer, where the setter can request a stop in the original conversation.

On a GitHub authorization detail, `affects.workflows[]` carries `id` and `name`. Each visible `affects.timers[]` also carries `detailRef` for `workflows/{detailRef}`. If there are dependencies the viewer cannot inspect, `hasHiddenDependents: true` is the only indication. While legacy scopes are being indexed, `affects.incomplete: true` means the list can grow on a later read.

A timer detail includes `can.stop`. A signed-in web member linked to the setter, or a current agent admin who can see the timer, can post `{}` with the quoted detail version in `If-Match` and an `Idempotency-Key` to `/v1/web/agents/{agent}/timers/{detailRef}/stop`. A changed active timer returns 412. A successful stop cancels future firings and announces the stop once at its original destination. Repeating the same request returns its original receipt.

The timer list verifies the original conversation audience before probing repository visibility. If a paused repository would now be read on a different basis or under a different account, the setter confirms it in that conversation. A timer created before per-repository consent was recorded also requires that confirmation.

For POST and DELETE, send `X-AOA-Web: 1` and `Content-Type: application/json`. The browser supplies an `Origin` matching `PUBLIC_ORIGIN`. Preserve each endpoint's concurrency headers, such as `If-Match` and `Idempotency-Key` for revocation and workflow stop. A missing or expired session returns 401, failed CSRF checks return 403, and an inaccessible agent or resource returns 404. An unavailable web sign-in configuration returns 503. Trusted backends use the original `/v1/agents/{agent}` routes with Bearer credentials and `X-Aoa-Viewer`. Requests authenticated by a web session ignore caller-supplied viewer and role assertions.

## The admin API

Every request carries `authorization: Bearer $ADMIN_KEY`. There is one admin key and it can do everything below; treat it accordingly.

### Tenants and registrations

Do not enable watches with per-repository webhook secrets until incoming events are checked against the registered numeric repository ID (#450).

| Request | Body | Effect |
|---|---|---|
| `POST /v1/admin/tenants` | `{"id","name"}` | Creates a tenant and returns an API key for it, once. Calling it again for the same tenant issues a further key; earlier keys stay valid. Only a hash of each key is stored. |
| `GET /v1/admin/tenants/:id/github-installations` | | Which installations of the GitHub App are this tenant's (`{"installations":[...]}`): read only, to check before registering one (registering moves an installation that is another tenant's). |
| `POST /v1/admin/tenants/:id/github-installations` | `{"installation_id"}` | Says a GitHub App installation belongs to this tenant (one that is another tenant's is moved). An installation on a person's own account need not be registered here: when that very person confirms a group chat's link to a repository under it, they are told so and it is connected, in the same step, to the tenant the chat is of, only where it is nobody's yet. An organisation's installation is still registered here. To bring people back to the confirmation by themselves after they install the App or add a repository on GitHub: in the GitHub App's settings, set the Setup URL to `<the deployment's public origin>/v1/github/setup` and tick Redirect on update (where the App requests user authorisation during installation this cannot be set: GitHub then promises to come back, to the callback address there already is, only after a first installation, and it goes on from there just the same; whether it comes back after a repository is added to an installation there already is, GitHub does not say). It works without this too; people then open the link again themselves. |
| `POST /v1/admin/tenants/:id/github-repos` | `{"repo":"owner/name"}` | Registers one repository for a per-repository webhook. Returns `webhook_secret`, once. Calling it again for the same repository replaces the secret at once, so the webhook configured with the old one stops being accepted until it is updated. |
| `POST /v1/admin/tenants/:id/identities` | `{"provider","external_id","user_id"}` | Says an outside account (for GitHub, its numeric id) is this tenant's user. |
| `POST /v1/admin/tenants/:id/feishu-apps` | `{"app_id","app_secret","bot_open_id","transport", ...}` | Registers or updates a Feishu app. `transport` is `long_connection` or `webhook` (which also needs `encrypt_key`). |
| `GET`/`PUT /v1/admin/operator-contacts` | `{"contacts":[{"connector":"feishu","app_id","open_id"}]}` | Optional. Who of whoever runs this service is sent a card when the GitHub App itself lacks events a chat's watch waits on (#223): what is missing, a link to the App's settings and three steps, and how many chats wait (no chat or repository named). An empty list is allowed: the chat is then told how to pass it on by hand. |
| `GET`/`POST /v1/admin/tenants/:id/branch-prefix` | `{"prefix"}` | What the branches the tenant's sandbox work pushes to begin with (default `agent/`; `null` puts it back). One to three path segments, each ending in `/`. |
| `POST /v1/admin/tenants/:id/chat-repos` | `{"chat","repo"}` | Lets tasks from one group chat use a repository: one more each time it is called, up to ten to a chat (before, a chat had one, and this replaced it). `{"chat","repo","unlink":true}` takes that one away; `"repo": null` takes them all away. Answers with the repositories the chat is then linked to. Nothing is lent to a chat that has since taken in people from outside the organisation: a chat app the tenant is reached through is asked each time, and where none says the chat is internal (also where it gives no answer), nothing is lent until one does. A yes is taken as still true for 30 seconds, so a chat that takes in an outsider stops being lent to within that long. A tenant reached through no chat app has nothing to ask, and its links are as the operator made them. Going back to a version from before chats could have several repositories: links made since are not known to it (make them again there), and those taken away since stay taken away. Coming forward again, what was done there is taken up: a link made there is a link here, and one taken away or replaced there is gone here. The exception: one made there for a chat that already has ten here is dropped, and is to be made again by hand once there is room. People do not need this route: in a group chat of the organisation's own, asking the agent to work on a private repository the chat is not set up for puts a link before the chat, at which whoever administers the repository on GitHub confirms (signing in to GitHub; nothing of their sign-in is kept); the chat is then told, and what was asked goes on by itself. Asking in the chat to take such a link away works the same way. A link made through this route cannot be taken away by asking in the chat: it names no repository number, and is the operator's to remove. |

### Looking inside

| Request | Returns |
|---|---|
| `GET /v1/admin/scopes/:scope` | A scope's state: inbox counts, recent events, runs, memory files, timers, tasks, outbox, today's tokens, health figures, the latest audit entries, and `waits` (below). The outbox entries show no text for a message written after a run read outside text, or for the answer to a request that waited. Runs, tasks, timers and outbox entries each carry a `place`: the kind of place they speak at or went to, as the connector's name and one word of its own for the kind (`feishu:chat` a chat itself, `feishu:reply` a reply to one message, `feishu:thread` inside a thread, `feishu:private_chat` a person's own chat, `feishu:private_interaction` shown to one person alone; `unknown` where the connector does not say), and nothing of which chat, message or person; `nowhere` means there is no place and nothing is sent anywhere else instead, and a timer's `to be set anew` that it was set before places were kept and its place could not be made out, so that it has to be cancelled and set again. URL-encode the scope name. |
| `GET /v1/admin/scopes/:scope/memory?path=...` | One memory file. |
| `GET /v1/admin/tasks/:id` | A sandbox task's state. Secrets are hidden. |
| `GET /v1/admin/tasks/:id/files/{events,hooks,stderr}` | The tail of one of the task's logs. |
| `POST /v1/admin/tasks/:id/probe` | Runs checks inside the task's container (what it can reach, what it holds). |
| `POST /v1/admin/tasks/:id/kill-container` | Destroys the container, to exercise recovery. |
| `GET /v1/admin/registry/status` | The version ID of the running Registry object, or `null` if version metadata is unavailable. |
| `GET /v1/admin/feishu-links/:app_id` | The state of a Feishu long connection. |
| `POST /v1/admin/feishu-apps/:app_id/oauth` | How that app's authorisations are obtained: `{"token_endpoint":"v2"}` or `"v3"` (the default) for which of Feishu's token endpoints is used; `{"offline_access":true}` to ask people for leave to renew, so an authorisation lasts. Either or both. See [Connectors](connectors.md). |
| `POST /v1/admin/feishu-apps/:app_id/ambient` | `{"announce":true}` (alone, or with `allowed` in the same save) makes turning recording on post a card in the group about it (with no off button: it is turned off only from here); off by default, when nothing is posted. It applies to recording turned on from then; one being turned on keeps what it was turned on with. Alone, it takes nothing else (`default_on`, `backfill` and `cursor` go with `allowed`; 400 otherwise). `{"allowed":true}` lets this app's groups be recorded; with `"default_on":true` recording is on by default (turned on as the bot is added to a group of the organisation's own, and at once in those it is in that nobody decided for; a page of the groups the bot is in at a time (50 at most), saying how many were turned on and skipped, and `next_cursor`: send it back as `"cursor"` for the next page, until it is `null` (where the groups cannot be listed, 503: ask again with the same cursor); with `"backfill":false` only groups the bot is added to from now on, none it is in already); `false` ends recording in all of them at once (each chat's decision is kept: those nobody decided for come back on as the default is set again; those turned on by hand are turned on by hand again). See [Connectors](connectors.md). |
| `POST /v1/admin/feishu-apps/:app_id/ambient` (proactive replies) | `{"speak_default":false}` turns proactive replies off in this app's chats that were not set apart (`true` by default; turned on, from that moment); `{"goal":"..."}` sets the app's scope for them (at most 500 characters), `null` for the built-in one. Both may go together, not with `allowed`, `announce` and the rest. Proactive replies only speak once a later part of #165 step 2 ships. |
| `GET`, `POST /v1/admin/feishu-apps/:app_id/chats/:chat_id/ambient` | Recording in one group: `GET` says whether it is on, whether turning on is done (`ready`: the card sent where this generation posts one, and its Brain on; `announce` says whether it does, as the app was set when it was turned on), how far each step got (`announced_gen`, `ready_gen`, `cleared_gen`), its generation, who turned it on and when (`(default)` where it was by default), and the retention; `POST {"on":true,"retention_hours":24}` turns it on (where it is on already, no change and no second card, only a retention given is taken; after checking the chat is the organisation's own, the bot is in it, and all members can be listed, and, where the app has `announce`, showing the group a card about it; 409 with the reason if any of that fails, and it is not on); `{"on":false}` turns it off and empties what was kept. `{"speak":false}` turns only this chat's proactive replies off, `true` on (from that moment), `null` back to the app's default; recording itself is left as it is. `GET` also says `speak`, `speak_since` and `goal` as in force (`goal` null for the built-in scope). |
| `GET`, `DELETE /v1/admin/feishu-grants/:app_id/:tenant_key/:open_id` | Whether one person's authorisation to read their documents stands; `DELETE` takes it away. Never returns a token. |

### Other endpoints

| Request | Purpose |
|---|---|
| `GET /healthz` | Liveness. |
| `POST /v1/github/webhook` | GitHub deliveries. |
| `POST /v1/feishu/events/:app_id` | Feishu deliveries (webhook transport). |
| `GET /v1/feishu/oauth/callback` | Where Feishu sends a person's browser after they authorise reading their documents. |
| `/v1/console/...` | The console connector; authenticated with a tenant API key. See [Connectors](connectors.md). |

## Watching it

The Worker writes structured logs (one JSON object per line); observability is enabled in `wrangler.jsonc`. There is no alerting built in.

`GET /v1/admin/scopes/:scope` includes a `health` object worth watching:

| Field | Means |
|---|---|
| `oldest_pending_age_ms` | How long the oldest unhandled event has waited. Should stay near zero. |
| `dead_events` | Events given up on. |
| `undeliverable_messages` | Messages that could not be delivered after all retries. |
| `unverified_messages` | Messages that may have been delivered and could not be checked; they are not sent again. |
| `lost_tasks` | Sandbox tasks whose container was lost and could not be restored. |
| `abandoned_runs` | Runs entered five times without finishing. |

`undeliverable_messages` counts messages that ended as `dead` only; ones that ended as `unverified` are counted in `unverified_messages`.

### What the scope is waiting on

`waits` lists, in one shape, the latest 20 requests that waited for a condition (a person authorising, say) and the latest 20 approval questions. Each entry has `kind` (`request` or `approval`), `id`, `state`, `shown` (whether the invitation or the question was delivered) and `since` (when it began). It is read-only; approvals are kept where they always were.

| `state` | For a request | For an approval |
|---|---|---|
| `waiting` | The condition does not hold yet. | No answer yet. |
| `continuing` | Taken up; a run is making the call again. | |
| `answer to be sent` | The run ended; its answer is in the outbox. | |
| `reconciling` | | An answer was sent to the worker and is not yet confirmed. |
| `done` | Answered. | Approved. |
| `refused` | | Refused. |
| `failed` | Its answer could not be delivered. | |
| `withdrawn` | Called off by the person, ran out of time, or what it waited for was taken away. | Withdrawn. |
| `cannot be verified` | Its answer may have been delivered; that could not be checked. | Whether the answer took effect cannot be found out. |

Why a request ended is in the audit entry `request.ended`.

### Message statuses

An entry in `outbox` has one of these statuses.

| Status | Means |
|---|---|
| `pending` | To be sent, or being retried. |
| `draft` | The answer of a request being carried on, while its run is still under way. Nothing sends a draft. |
| `sent` | Handed over, and the outside system confirmed it. |
| `void` | Never handed over: the request it belonged to was called off or no longer stood, what the run that wrote it had read may no longer be passed on (the authorisation ended), or the invitation it was to show could no longer be used. Its text is removed. |
| `dead` | Given up, and it is certain nothing was posted: every attempt was refused by the outside system. Also the ending for any failed message on a connector that states no window for repeats. |
| `unverified` | Not sent (again), though an attempt may have arrived and that cannot be checked. This is what a message becomes when its retries are used up after an attempt with no clear answer, or when its first attempt is older than the window in which the system drops repeats (one hour for Feishu). Its text is removed. It is never sent again. |
| `withdrawn`, `reconciling` | Approval questions only. See [Approvals](approvals.md). |

Two columns tie a pending message to what its run read, and neither is returned by the admin API. `guard` holds what the message may go out under: the connector, and the condition and generation the read was made under. It holds no document text. `source` is no longer written; it was used only for follow-ups on kept answers, which have been retired. Migration 22 cleared `source` on every row when it ran, queued ones included. `guard` is cleared as soon as the message is no longer `pending` or `draft`, however it ended.

A run that reads notes, for the length of the run only, what it read and what it read under: the call that reads it (which holds the document's link), the document's id, and the connector, condition and generation. This is so that the checks before each model call and each send can be made. The note is removed when the run ends. No message ids, hashes or passages of text are noted.

Task approval prompts and cancellation choices are private. On the first activation of each Brain after deployment, migration 71 marks its `ask:` and `which:` outbox rows private, redacts stored errors, and erases the text of finished deliveries. Pending sends and reconciliation retain their text until they finish. The migration has no feature flag. Rolling back the Worker cannot recover erased text. Keep or redeploy the reader that reconstructs active prompts from their question state so people can still answer through pull channels.

### Fixed messages from the system

These are the ones that go with requests that wait and with reads. They are written by code, not by the model, appear in `outbox` with their text, and are sent in Chinese if the person's latest message in that conversation has Chinese characters in it, in English otherwise (the English wording is shown here).

| Sent when | Text begins |
|---|---|
| A run that had read something was stopped before a model call because what it read under no longer holds. What it had written and not sent is `void`. | "I stopped before finishing: the authorisation for what I was reading has ended. Please ask again." |
| A message written after a read was not sent because what it was read under no longer holds, or its time was up; it is `void`. It is also not sent when the owner of that condition could not be asked after eight tries, and the notice then says that the authorisation could not be confirmed rather than that it ended; those eight are counted apart from delivery attempts. Not sent when the person called the request off, for an invitation, or when the message ended as `unverified`. | "I did not send what I had written for you…" |
| A carried-on request's run ended without writing an answer. | "I could not finish what you asked for earlier. Please ask again." |
| More than one request could be meant by a cancellation. The opening sentence is the model's, in the person's language, with a fixed sentence (chosen the same way) as the fallback; the numbered list is the person's own words. | "More than one of your requests could be meant. Which one?" |

The first two share one key, `withheld:<run id>`, so a person gets at most one of them for a run, whichever comes first and however many of the run's messages were withheld.

### Log lines and audit entries

| Log line | Means |
|---|---|
| `received_shown` | The sign that a person's message arrived (on Feishu, a reaction) was shown; `ms` is the time from the message being stored. It is written only when the outside system confirmed the sign. If the line is missing for Feishu messages, check the app's reaction permission; it is also missing, by design, when the sign was skipped because the message had already been dealt with or 15 seconds had passed. |
| `request_answered` | The answer of a carried-on request was delivered; `claim_to_receipt_ms` is the time from the request being taken up to the channel confirming the answer. |
| `message_unverified` | A message was given the status `unverified` before another attempt was made (its request no longer stood, or the window for repeats had passed); `outbox_id` names it. |
| `message_undeliverable` | A message was given up after its retries, as `dead` or as `unverified`. |

| Audit action | Means |
|---|---|
| `request.waiting` | A request was kept; `on` says what it waits for. |
| `request.resumed` | A request was taken up; `run` is the run carrying it on. |
| `request.ended` | A request ended; `as` is `done`, `failed`, `cancelled`, `expired`, `void` or `unverified`, and `why` says what ended it. |

## Limits

Those marked "can be set" can be set for each tenant; the table gives what holds where they were not. The rest are constants in the code.

```bash
# A tenant's limits as they stand, and the defaults
curl -H "authorization: Bearer $ADMIN_KEY" https://<your domain>/v1/admin/tenants/<tenant>/limits
# Set some of them: those not named stay as they are, and null puts one back to the default
curl -X PUT -H "authorization: Bearer $ADMIN_KEY" -H "content-type: application/json" \
  -d '{"scope_daily_tokens": 5000000, "scope_active_tasks": null}' \
  https://<your domain>/v1/admin/tenants/<tenant>/limits
```

Their names: `scope_daily_tokens`, `scope_control_daily_tokens`, `tenant_daily_tokens`, `scope_active_tasks`, `tenant_sandboxes`, and `run_steps` (how many times one run of the agent may ask the model, 1–100), `task_minutes` (how long one sandbox task may run, 5–480), `task_model_calls` (how many times one sandbox task may ask the model, 1–5000). The first five are whole numbers, 0 or more; the last three have their own ranges and cannot be 0 (to have no tasks run, set how many may be under way to 0). `task_minutes` and `task_model_calls` are fixed for a task as it is handed over: one already running goes by what held when it began; `tenant_daily_tokens` is either 0 or at least 20000 (that much is set aside before every call to the model, so a smaller day could never begin one). The answer's `overrides` are the figures set for this tenant, and `least` and `most` the smallest and largest each may be. A tenant that does not exist answers 404; a change that is not well formed, 400.

Setting either ordinary daily token limit to zero closes ordinary model admission at that level. Running sandbox tasks finish and report their usage. Setting a concurrency limit to zero prevents new tasks from starting.

`scope_control_daily_tokens` is a separate allowance for addressed human control requests after ordinary admission closes. It defaults to 100,000 tokens per scope per UTC day. Set it to zero to also disable control model calls. Each control request gets at most one short model call. It can stop an eligible timer, task or repository watch. Other work stays queued. The scope inspection response reports `control_tokens_today`.

Raising a daily limit wakes parked scopes to recheck admission. They also retry at the UTC day boundary.

| What | Limit |
|---|---|
| Tokens per scope per day | 2,000,000 (can be set) |
| Control tokens per scope per day | 100,000 (can be set) |
| Tokens per tenant per day | 20,000,000 (can be set) |
| Model steps per run | 16 (can be set) |
| Events claimed into one run | 40 |
| Sandbox tasks at once | 3 per scope, 5 per tenant (both can be set) |
| Sandbox task: startup / idle / lifetime | 5 min / 15 min / 2 h (the lifetime can be set) |
| Sandbox task: model calls | 400 (can be set) |
| Sandbox task: recoveries after losing the container | 2 |
| A push held for approval | 50 min |
| A carried-on request, from being taken up to its answer being handed to the channel | 1 hour. Past it nothing more is read and an unsent answer is not sent. |
| A message whose condition cannot be checked because its owner cannot be asked | Put off 8 times, about a minute apart, then given up: `void`, or `unverified` if an attempt may have arrived. The person gets the notice. |
| An invitation to authorise on Feishu | 10 min. A request waits no longer than the invitation it was shown with. |
| `index.md` loaded into a run | The first 4,000 characters |
| `instructions.md` loaded into a run | The first 8,000 characters |

A memory file longer than its limit is stored whole; the run is told that the rest was left out and to shorten it.
| Model request from the sandbox | 4 MB |
| Push from the sandbox | 64 MB |

## Retention

| Data | Kept for |
|---|---|
| A finished task's container, checkpoints and records | 24 hours |
| The text of handled events | 30 days (the record itself, without its text, for 365 days so that a late redelivery is still recognised) |
| Delivered messages and finished timers and tasks | 30 days |
| An ended request (the record of a wait) | 30 days |
| A conversation's transcript | Kept in full while the conversation is in use. Once a conversation has been quiet for 30 days it is cut back to roughly its latest 200 items (the cut lands on a user turn, so slightly fewer may remain). There is no upper limit on how long an active conversation's text is kept. |
| What the agent said in a private conversation (`said`) | Removed with its conversation's transcript: when a run's items are cut, that run's `said` rows go too. Not tied to the outbox row, which goes after 30 days on its own. |
| Audit entries | 365 days |

## Cost notes

- A Brain is awake only while it handles events. A scope that still holds events also wakes briefly once a day to remove old records, until none are left; otherwise an idle scope costs storage only.
- A sandbox task holds a container for as long as it runs.
- A Feishu app on the long connection keeps one Durable Object awake all the time.
- Model usage is bounded by the daily budgets above. All tenants share the one model key.

## Pilot a web–Feishu identity link

Set `PERSON_IDENTITY_LINKING` to the exact agent IDs in the pilot, separated by commas or whitespace. An unset or empty value enables no agents. Removing an ID stops pairing, counterpart lookup and notification delivery for that agent. Outstanding operations must still match their expiry and generation when it returns. Sign-in, existing chat sessions and native permissions keep their usual behavior. Before permanently retiring a pilot, remove its active links while the pilot is enabled.

The agent needs a configured web workbench and Feishu app. The app must be able to read the individual's current name and active membership. If the provider cannot verify either, the browser cannot finish pairing and the lookup grants no cross-entry access. Confirm directory visibility for the pilot users before rollout. [Feishu user lookup](https://open.feishu.cn/document/server-docs/contact-v3/user/get)

1. Sign in to the agent's workbench with your own account and request a five-minute code. Keep the two hyphens and send the code directly to that agent in a Feishu DM. Reissuing supersedes the previous code. A code disclosed in a group, reply or thread is spent. Sending the matching code without its hyphens as a whole DM also spends it; request a fresh code.
2. In the DM, check the masked web account and the disclosure. Reply “确认” or “拒绝”. If another question is open or the agent posted again after the consent prompt, an ordinary reply continues the conversation. To answer the link question, use “确认关联” or “拒绝关联”. If you separately consent to history sharing in the future, the other entry may see earlier and future private conversations with the assistant. Only link accounts you control.
3. Return to the browser session that issued the code. Check the Feishu display name and confirm or cancel. The web and Feishu entries receive a private notice. Open Settings › Account on the web or use the command in the private Feishu notice to unlink. A stale command cannot remove a newer link.
4. A registered agent admin can list active links and remove an individual pairing using the handle and generation from that list. Changes are audited and both entries are notified. The web API's routes, response shapes, polling interval and errors are in the [browser contract](../src/person-links/web-contract.ts).

Code issuance allows three attempts per web member per ten minutes. Five unsuccessful guesses lock the sending account for ten minutes. Aggregate limits also apply. The browser receives a Unix-millisecond retry time on a 429. This pilot provides pairing and a live lookup. Each resource reader and any history-sharing feature have their own access checks.

### Identity OAuth encryption keys

1. In the deployment secret manager generate a fresh 32-byte random AES key, encoded in standard base64. Give it a unique version label. Store the full JSON object `{"active":"v1","keys":{"v1":"<base64 key>"}}` as the Worker secret `PERSON_LINK_TOKEN_KEYS`. Supply the JSON on stdin to `pnpm exec wrangler secret put PERSON_LINK_TOKEN_KEYS` for the target deployment. Keep the recoverable copy in the secret manager. Shell arguments, logs, Wrangler vars and the Registry database must contain no key bytes.
2. To rotate, first publish a ring containing both keys with the old version active. Once all Worker instances can read both versions, publish the same ring with the new version active. New writes and successful refreshes then use the new key. During rollback keep both keys readable.
3. Retire the old key only after checking that pending and active identity credentials referencing its version have all been renewed, re-encrypted or erased. If that cannot be verified, keep the old version. If a lost key makes a grant unreadable, suspend linked access and ask the member to link again.

An approved GitHub write that receives a rate limit releases its target lock. The runner waits for the provider’s retry time, then checks the frozen approval and target again and obtains a fresh ticket. A denial or any new text reply from the original approver while the prior ticket is held cancels that retry if the write proves unsent. Even unclassified text requires fresh approval. A ticket that expired before dispatch can be released. An ambiguous send, including an older ticket without dispatch evidence, still requires provider readback.

A write waits at least 30 seconds between attempts. If five attempts are throttled, or GitHub’s deadline would outlast the approval, the agent stops and tells the requester. A permission 403 stays terminal even when GitHub also includes quota headers. A 403 must explicitly report a rate limit to qualify for retry. Two limits remain: a GraphQL rate limit inside an HTTP 200 result uses readback, and throttled preflight reads can refuse the operation.
