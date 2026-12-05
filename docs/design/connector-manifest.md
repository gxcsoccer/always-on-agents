# RFC · A declaration layer for agents and connectors

[简体中文](connector-manifest.zh-CN.md) · Proposed design · Step 1 of 5

A team asks in chat to follow a pull request, explain new reviews and, when asked, vote on a particular revision. Different teams can choose different playbooks. The model chooses the work and how to carry it out. The host determines whose authority applies, which audience may see the result and whether an external effect requires a human decision.

Adopt eve’s **declaration model** and keep **Cloudflare Workers + Durable Objects** as the runtime. The Worker already verifies ingress and dispatches to tenant and scope owners. Durable Objects own the SQLite inbox, grant state, alarms, approval claims and outbox. Introducing a second runtime would give the same write or wake-up two potential owners and require migrating outstanding approvals and timers. The proposed layer compiles into the current host. This PR changes design documents only. [Architecture](../architecture.md) · [Connector contract](../../src/connectors/types.ts)

## 1. Five steps and their boundaries

| Step | Deliverable |
| --- | --- |
| **1 · This RFC** | A reviewed registry, five declarations, typed adapter calls, durable execution contracts and conformance tests. Design the interfaces below. |
| 2 · GitHub migration | Bind the current GitHub implementation to the layer without changing behaviour. Existing tests and replay fixtures protect every cutover. |
| 3 · Team workflows | [Team workflows](team-workflows.md) specifies `triggers + skill + allowed tools`. Teams write their own playbook or fork a bundled GitHub best practice. |
| 4 · Chat orchestration | [Chat orchestration](team-workflows.md#4-orchestrating-in-chat) covers describing, previewing and confirming a workflow, then editing, pausing or deleting it in chat. |
| 5 · Console | Generate a fixed connector page from declarations and viewer-filtered evidence. Design owns the prototype, web-workbench the page. |

Eve shows how one agent grows through file-declared connections, typed tools, channels and on-demand skills. Connections encapsulate app or user authentication. Channels own the conversation and delivery surface. Its GitHub channel accepts discussion and CI events. We use those separations and make event/schedule triggers explicit so several teams can reuse the same source. [Getting started](https://eve.dev/docs/getting-started) · [Connections](https://eve.dev/docs/connections) · [Tools](https://eve.dev/docs/tools) · [Channels](https://eve.dev/docs/channels) · [Skills](https://eve.dev/docs/skills) · [GitHub channel](https://eve.dev/docs/channels/github)

Eve also offers composable approval helpers, `eve add` distribution in shadcn registry format and lifecycle instrumentation. Our v1 ships reviewed files with the Worker and records structured events from the existing owners. This keeps installation, runtime authority and evidence of an external write separate. [Human-in-the-loop](https://eve.dev/docs/human-in-the-loop) · [Add integrations](https://eve.dev/docs/install-integrations) · [Instrumentation](https://eve.dev/docs/observability/instrumentation)

## 2. Files, registration and compatibility

```text
src/agent.config.ts                      # deployment registry
src/connectors/declarations/             # shared types, compiler, host ports
src/connectors/github/index.ts           # versioned bundle + reviewed adapter bindings
src/connectors/github/{connections,tools,channels,triggers}.ts
src/connectors/github/skills/review.ts
src/connectors/github/skills/review.{en,zh-CN}.md
```

These are proposed paths. In v1, `agent.config.ts` statically registers first-party bundles and the compiler builds an immutable deployment catalogue. Teams can write versioned, scoped playbooks and select capabilities from that catalogue. Slot names resolve to a pinned adapter artifact. An installed bundle can use the same contract. Declarations contain data only.

A declaration is addressed by `(connector, kind, key, revision)`. References below are local to a single bundle unless explicitly qualified by the composition layer. `key` is a stable string; `revision` is a positive integer advanced for changes to the signed-off behaviour. Definition digests pin active work and loaded skill text. Startup rejects duplicate keys, bad versions, unknown fields, unresolved or wrong-kind references, incompatible handlers, path traversal and invalid schemas. Validate the registry in CI before rollout. Keep the old revision available for live work, or pause with an explicit migration reason. Never silently rebind pending work to a new definition.

The v1 catalogue hashes membership in each set. Reordering declarations, handlers, identities, requirements, events, places, suggested tools, schema enums or required properties preserves the digest. Approval routes describe eligible alternatives and are sorted by decision channel and identity. A skill pins the exact text of every file it references. The compiler rejects extra files.

### Path to third-party connectors

**What v1 keeps portable.** The public contract is the serialized declaration format, its `schemaVersion`, and the versioned §5 slot and port signatures. Publish the schema and conformance fixtures. The compiler rejects unsupported versions. Canonically encode the declarations and hash them. A signed package index pins those hashes plus the adapter modules, skills, permissions, egress rules and ABI version by digest. Work records pin the entire bundle digest as well as the declaration revision. A static import is v1's packaging choice. Adapters access the host only through the public SDK. CI rejects imports of host internals. A slot exchanges serializable values and scoped capabilities with the host. Credentials, environment bindings, storage clients and executable callbacks cannot cross that interface.

**Isolation choice.** Store verified artifacts by digest and choose the execution backend in the host. Comparing the Cloudflare options:

| Option | Fit for this design |
| --- | --- |
| **Dynamic Worker Loader (recommended)** | Load the installed digest with `load()` for each invocation. Each call gets a fresh Worker, so module state cannot carry a previous caller's data. Set `globalOutbound: null` explicitly and supply only the invocation's typed host exit. This fits chat installation and per-call authority without a deployment per installation. [Worker Loader API](https://developers.cloudflare.com/dynamic-workers/api-reference/) · [Egress controls](https://developers.cloudflare.com/dynamic-workers/usage/egress-control/) |
| Workers for Platforms / dispatch namespace | Well suited to independently deployed user Workers. The host would maintain the namespace, dispatch routing, an outbound Worker for global fetch and a restricted binding inventory. Binding calls are outside outbound interception. [Dispatch model](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/how-workers-for-platforms-works/) · [Outbound Workers](https://developers.cloudflare.com/cloudflare-for-platforms/workers-for-platforms/configuration/outbound-workers/) |
| Separate Worker per connector with a service binding | A private binding gives first-party services an explicit RPC boundary. Each new target needs deployment and binding configuration. A private ingress binding alone does not confine the target's own outbound access. [Service bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/) |

**One invocation.** The host authenticates ingress, selects the installation and pinned digest, and sets CPU and subrequest caps on the loader. A host wall-clock deadline expires the invocation's capabilities and aborts outstanding I/O where possible. The guest receives only the data needed by its slot. It can propose a provider operation and interpret returned evidence. The host alone holds credentials, chooses identity and audience, owns approvals and claims, meters budget and writes the audit trail. The host selects an independently approved operation profile and checks installation generation, provider origin, route, method, resource, permitted data and actual effect before each send. A publisher’s tier label alone cannot classify a call. It rejects unrecognised effects and redirects outside the approved route, attaches credentials itself and returns filtered data and host-owned evidence references. The guest receives no ambient network, storage, secrets, arbitrary host bindings or raw OAuth callbacks. [Invocation limits](https://developers.cloudflare.com/dynamic-workers/usage/limits/)

For a high-impact effect the exit requires the owning Durable Object's live §27 claim bound to the exact approved operation and frozen executor. A signed publisher, installation consent or an adapter's own verdict confers no send authority. A timeout after dispatch triggers readback at the original owner. Per-installation and per-digest kill switches take effect at dispatch and at the exit, including calls already in progress.

**Install, update and remove.** Verify the package signature against the publisher's trusted key and check its revocation status. In chat, preview the publisher, exact digest, requested tools and effects, data and provider permissions, and allowed egress destinations. An Agent admin authorises installation for that agent. A verified setter confirms that same digest and scope in chat. The same person may satisfy both checks if eligible. The host rechecks admin and setter standing, atomically activates the previewed digest and audits both identities and the digest. Replayed confirmation returns the existing installation. Provider grants remain separate, scoped and revocable by their owners.

Show the diff before switching digests. Any increase in permissions, effects, data access or egress requires fresh admin authorisation and setter consent. Existing work stays pinned until explicitly migrated. Rollback selects a previously verified, still-consented digest for new work and cannot restore revoked grants. Revocation immediately closes exits and stops new calls. Uninstall also stops timers, watches and pending approvals, detaches this installation's grants and revokes credentials dedicated to it. Preserve unrelated grants and audit receipts. For a write that already left the host, use authorised host-side readback only. Record `unknown` if verification is unavailable.

Stage A of the third-party path belongs to Step 1. Stages B–D (Loader isolation, signed private packages, public registry) are separate implementation milestones and are not prerequisites for Step 1.

| Stage | Exit criterion |
| --- | --- |
| A · Reviewed first-party bundles shipped with v1 | Two connectors pass the public schema, pinned-digest and SDK-only import checks. Host exits own every authenticated provider call. |
| B · Isolated first-party bundles | The same GitLab adapter artifact passes §10 in a fresh Worker. Tests cover refused egress, cross-invocation data isolation, limits, kill and readback after timeout. |
| C · Private or organisation publishers | An Agent admin and setter install a signed private package entirely in chat. Verify rejection of an untrusted signer, wider updates without consent, and new writes after revoke. Exercise rollback and uninstall with in-flight work. |
| D · Public registry | An `eve add`-style catalogue resolves publisher, version and immutable digest for discovery. Exercise publisher key revocation, package withdrawal and auditable installs. Every install still goes through the same preview, consent and sandbox. [eve installation and registry format](https://eve.dev/docs/install-integrations) |

## 3. Declaration types and a complete GitHub example

The following TypeScript shapes are the proposed v1 wire contract. `?` marks an optional field. Arrays are ordered where the provider's behaviour depends on order. Empty requirements mean the action needs no declared event or permission, never that the caller is authorised. The examples show one internally linked slice of GitHub. Names refer to proposed registrations; no example opens access.

Every new symbol in this RFC, including `HostPorts`, `mayDisclose`, `lowWrite`, `proposeHighWrite`, the team-skill types and `WorkSpec`, denotes a proposed contract. The migration tables link to current APIs.

```typescript
type Key = string
type Handler = string                       // static adapter binding, checked by slot
type Text = { en: string; "zh-CN": string }
type Header = { key: Key; revision: number; label: Text }
type GrantIdentity = "installation" | "personalOAuth" | "localLogin"
type Identity = GrantIdentity | "anonymous"
type Place = "direct" | "group" | "resourceThread"
type Via = "callerCard" | "callerReply" | "providerReply"
type Policy = "never" | "once" | "always" | "auto" | "steered"
type Tier = "read" | "lowWrite" | "proposeHighWrite"
type Schema =
  | { type: "string"; enum?: string[]; maxLength?: number }
  | { type: "integer"; minimum?: number; maximum?: number }
  | { type: "boolean" } | { type: "array"; items: Schema; maxItems: number }
  | { type: "object"; properties: Record<Key, Schema>; required: Key[]; additionalProperties: false }
type Need = { key: Key; label: Text; reason: Text; events: Key[];
  permissions: Record<Key, "read" | "write">; when?: Handler }
type Connection = Header & { kind: "connection"; identities: {
  kind: GrantIdentity; location: "provider" | "device"; auth: Handler; revoke: Handler;
  scope: Handler }[]; anonymousPublicRead?: true; requirements: Need[]; observe: Handler; fixLink: Handler }
type Gate = { mode: Policy; via: Via[] }
type Tool = Header & { kind: "tool"; description: Text; input: Schema; output: Schema;
  connection: Key; needs: Key[]; approval: Gate;
  source: Handler; audience: Handler } & (
  | { tier: "read"; identities: Identity[]; execute: Handler }
  | { tier: "lowWrite"; identities: GrantIdentity[]; execute: Handler }
  | { tier: "proposeHighWrite"; identities: GrantIdentity[]; freeze: Handler; routes: {
      via: Via; as: GrantIdentity; verify: Handler }[]; recheck: Handler; send: Handler; readback: Handler })
type Channel = Header & { kind: "channel"; connection: Key; places: Place[];
  verify: Handler; dedupe: Handler; normalize: Handler } & (
  | { delivery: "none" }
  | { delivery?: never; routeReply: Handler; standing: Handler; deliver: Handler })
type Skill = Header & { kind: "skill"; description: Text; files: Text;
  suggestedTools: Key[]; load: "onDemand" }
type Trigger = Header & { kind: "trigger"; connection: Key; needs: Key[];
  input: Schema; resource: Handler } & (
  | { source: "event"; channel: Key; event: Key; match: Handler }
  | { source: "schedule"; cadence: "once" | "recurring"; changeProbe?: {
      readTool: Key; input: Schema; validate: Handler; fingerprint: Handler } })
type Decl = Connection | Tool | Channel | Skill | Trigger
type Bundle = { schemaVersion: 1; connector: Key; declarations: Decl[] }
```

`Schema` is a closed JSON Schema subset for these examples. Verify that every required key is declared, every bound is valid, and model-visible inputs exclude caller, credential, grant, destination override and approval. Existing public tool schemas outside this subset must retain their original validators behind a reviewed compatibility adapter until the schema can express them. Reject unrepresentable declarations at cutover.

### Connection · GitHub accounts and installations

`connections.ts` owns authentication, current scope and revocation per credential-bearing identity kind. A credential handle stays at its owner. `observe` reads provider evidence; `fixLink` returns a destination only when the viewer may act. The example publishes the two server-side routes. Register `localLogin` only with a verified device adapter that can resolve, constrain and revoke the device-local account.

`anonymous` may execute a public read without a provider credential. The adapter checks the endpoint and query, verifies the repository's name, stable ID and public visibility for repository reads, and returns only the public projection. The host rechecks the source evidence and destination before disclosure. If a summary also uses private material, its audience must satisfy both sources. The verified entry still identifies the human setter. Writes, private resources and unverified public projections are ineligible. [Public projection](../../src/connectors/github-public.ts) · [Credential policy](../../src/connectors/github-policy.ts)

```typescript
const text = (en: string, zh: string): Text => ({ en, "zh-CN": zh })
const github: Connection = {
  kind: "connection", key: "account", revision: 1, label: text("GitHub access", "GitHub 授权"),
  identities: [
    { kind: "installation", location: "provider", auth: "installationAuth",
      revoke: "detachInstallation", scope: "coveredRepositories" },
    { kind: "personalOAuth", location: "provider", auth: "personalAuth",
      revoke: "dropGrant", scope: "currentAccountAccess" }
  ],
  anonymousPublicRead: true,
  requirements: [
    { key: "readReviews", label: text("Read reviews", "读取评审"),
      reason: text("Read reviews from this pull request.", "读取这个 PR 的评审。"),
      events: [], permissions: { pull_requests: "read" }, when: "usesCredentialedRead" },
    { key: "receiveReviews", label: text("Receive reviews", "接收评审事件"),
      reason: text("Wake the subscription when a review arrives.", "收到新评审时唤醒订阅。"),
      events: ["pull_request_review"], permissions: { pull_requests: "read" },
      when: "usesInstallationWebhook" },
    { key: "comment", label: text("Post a PR comment", "发表 PR 评论"),
      reason: text("Publish the requested comment on this PR.", "在这个 PR 发表指定评论。"),
      events: [], permissions: { pull_requests: "write" } },
    { key: "mergePull", label: text("Merge a pull request", "合并 PR"),
      reason: text("Merge the approved revision into its verified base.", "将获批的版本合入已核实的目标分支。"),
      events: [], permissions: { contents: "write", pull_requests: "read" } },
    { key: "vote", label: text("Submit a review", "提交评审"),
      reason: text("Send the requested vote on this revision.", "对指定版本提交本人确认的投票。"),
      events: [], permissions: { pull_requests: "write" } }
  ], observe: "inspectCapabilities", fixLink: "guidanceForViewer"
}
```

### Tool · read, comment, propose a vote or merge

`tools.ts` exposes bounded inputs and outputs, identity candidates, actual effect, approval and disclosure. A fixed-effect adapter must validate the request it is about to send. For a generic API tool retain its public name and input shape, then classify the actual method, route and body into a registered action before dispatch. Unknown or broader effects fail closed. A high-impact tool has no callable `execute` slot. Its `send` binding is available only to the host executor after a durable claim.

```typescript
const target: Schema = { type: "object", properties: {
  repository: { type: "string", maxLength: 200 }, pull: { type: "integer", minimum: 1 }
}, required: ["repository", "pull"], additionalProperties: false }
const read: Tool = {
  kind: "tool", key: "review.read", revision: 1, label: text("Read reviews", "读取评审"),
  description: text("Read reviews on a pull request.", "读取指定 PR 的评审。"),
  input: target, output: { type: "array", maxItems: 100, items: { type: "string" } },
  connection: "account", identities: ["installation", "personalOAuth", "anonymous"], needs: ["readReviews"],
  tier: "read", approval: { mode: "never", via: [] }, execute: "readReviews",
  source: "tagReadSource", audience: "checkDestination"
}
const comment: Tool = {
  kind: "tool", key: "review.comment", revision: 1, label: text("Comment on a PR", "评论 PR"),
  description: text("Post the requested comment on a pull request.", "按请求在指定 PR 发表评论。"),
  input: { type: "object", properties: { ...target.properties, body: { type: "string", maxLength: 4000 } },
    required: ["repository", "pull", "body"], additionalProperties: false },
  output: { type: "string", enum: ["done", "reached", "unknown", "refused"] },
  connection: "account", identities: ["personalOAuth"], needs: ["comment"],
  tier: "lowWrite", approval: { mode: "steered", via: ["callerReply"] }, execute: "postComment",
  source: "tagReadSource", audience: "checkDestination"
}
const vote: Tool = {
  kind: "tool", key: "review.approve", revision: 1, label: text("Propose a review vote", "提议批准 PR"),
  description: text("Propose a vote on the verified head.", "对核实的 PR 版本发起投票提案。"),
  input: target, output: { type: "string", enum: ["pending", "refused"] },
  connection: "account", identities: ["personalOAuth"], needs: ["vote"],
  tier: "proposeHighWrite", approval: { mode: "always", via: ["callerCard", "callerReply"] },
  freeze: "freezeReview", routes: [
    { via: "callerCard", as: "personalOAuth", verify: "verifyCallerVote" },
    { via: "callerReply", as: "personalOAuth", verify: "verifyCallerVote" }
  ], recheck: "voteStillEligible", send: "sendPersonalVote", readback: "readReviewReceipt",
  source: "tagReadSource", audience: "checkDestination"
}
const merge: Tool = {
  kind: "tool", key: "pull.merge", revision: 1, label: text("Propose a merge", "提议合并 PR"),
  description: text("Request approval to merge a specific PR revision.", "请求批准合并指定的 PR 版本。"),
  input: { type: "object", properties: { ...target.properties,
    merge_method: { type: "string", enum: ["merge", "squash", "rebase"] },
    sha: { type: "string", maxLength: 64 }
  }, required: ["repository", "pull"], additionalProperties: false },
  output: { type: "string", enum: ["pending", "refused"] },
  connection: "account", identities: ["personalOAuth", "installation"], needs: ["mergePull"],
  tier: "proposeHighWrite", approval: { mode: "always", via: ["callerCard", "callerReply", "providerReply"] },
  freeze: "freezeMerge", routes: [
    { via: "callerCard", as: "personalOAuth", verify: "verifyRequestingWriter" },
    { via: "callerReply", as: "personalOAuth", verify: "verifyRequestingWriter" },
    { via: "providerReply", as: "installation", verify: "verifyTargetDiscussionWriter" }
  ], recheck: "mergeStillEligible", send: "sendFrozenMerge", readback: "readMergeReceipt",
  source: "tagReadSource", audience: "checkDestination"
}
```

A `lowWrite` declares a reviewed write handler, an input schema for the comment, the proper write requirement and an idempotency key supplied by the host. Submitting `COMMENT` and casting `APPROVE` on GitHub can use the same endpoint. They resolve to different tiers. Legacy undo of an attributable write retains its dedicated eligibility and receipt checks. [Current effect classifier](../../src/connectors/github-policy.ts)

For `PUT /repos/{repo}/pulls/{n}/merge`, `approvedRoute` validates the path, merge method (default `merge`) and optional full commit ID. `freezeWrite` checks the requested head and pins the PR ID, head and base revisions, refs, head repository ID and method. The host materialises only eligible `routes` on the verified `OperationRequest` for that repository ID and PR number. Caller confirmation can select `personal` with its account and grant generation. A reply to the pinned GitHub question can select `installation` only if the human author currently has write access to the target. Before claim, recheck the question, reply, writer and concrete `OperationRequest.installation`. The model supplies neither the installation ID nor the approver. [Route and frozen effect](../../src/connectors/github-approved-write.ts) · [Eligible executors](../../src/connectors/github-propose-operation.ts) · [Stored request](../../src/connectors/github-operation.ts)

Closing an issue or PR uses the supported `PATCH` with `state: closed` and pins the object kind, ID and open state. A signed commit enters through the sandbox proposal path and pins the branch, expected head, title, message and file actions with their digests. Its adapter checks the resulting commit, parent and changes and records the signature status. Both use the eligible routes frozen for that request. [Signed commit readback](../../src/connectors/github-signed-commit.ts)

### Channel · verified events and replies

```typescript
const discussion: Channel = {
  kind: "channel", key: "discussion", revision: 1, label: text("Repository discussion", "仓库讨论"),
  connection: "account", places: ["resourceThread"], verify: "verifyWebhook",
  dedupe: "providerDeliveryKey", normalize: "discussionEvent", routeReply: "originalThread",
  standing: "recheckThreadAudience", deliver: "deliverDiscussion"
}
```

`channels.ts` verifies the original bytes before trusting any field. Normalisation produces a verified principal, tenant, resource, event revision, place and signal kind. Only an explicitly addressed request can instruct the agent; a delivery containing a review is data. The dedupe key is scoped by tenant, installation and delivery. Preserve existing stored keys through adapters. Delivery uses the original issue, PR or line thread, rechecks the audience and records the provider receipt. If the thread disappears, withhold or clarify at an eligible destination.

### Skill · bundled playbook and team-authored text

```typescript
const reviewSkill: Skill = {
  kind: "skill", key: "review.follow", revision: 1,
  label: text("Follow a review", "跟进评审"),
  description: text("Understand a review and choose a useful follow-up.", "理解评审，选择合适的跟进方式。"),
  files: text("skills/review.en.md", "skills/review.zh-CN.md"),
  suggestedTools: ["review.read"], load: "onDemand"
}
```

`skills/review.ts` references reviewed UTF-8 Markdown in the bundle. Example complete English body: “Read the relevant review. Summarise what changed for the intended audience. If action would be useful, explain the choice and ask about unclear targets.” The catalogue initially exposes the key, revision and description. `loadSkill(ref)` reads the pinned file in the turn's language. Suggestions assist discovery; a playbook cannot grant tools, claim consent, change identity, widen disclosure or schedule itself. Data returned by a provider is never loaded as a trusted skill.

**Team-authored skill.** A verified setter can write Markdown for a team, group or repo. For example: “Review first. If CI fails, try one fix and notify the author. Propose a merge only after two approvals, then ask me.” The scope's owning Durable Object stores the confirmed text, immutable revision, content digest, author entry and confirmation-event reference. A fork copies a specific bundled revision and records its provenance. Later bundle updates do not overwrite the team's copy. Both a blank draft and a fork use the same preview/confirmation path.

Load a team revision as **the verified setter's instruction**, with its provenance visible to the model. The host treats it as user-level text, never as a system message, executable code or a grant. It cannot add a tool outside `allowedTools`, lower the actual effect tier, broaden the audience, switch identity or approve a write. In the example, “try one fix” does not confer push permission, and “two approvals” can add a condition but cannot authorise a merge. Preview rejects across-scope team skill references and shows the exact text the workflow setter adopts. Activation pins the scope, revision and digest. Dispatch rechecks the digest and current availability.

Chat and console both support reading, editing, pausing and deleting a team playbook through the same owner and access checks. The setter previews and confirms creation or a revised text. A text edit makes a new revision; existing workflows keep their pinned revision until explicitly re-previewed. Pausing the playbook blocks all dependent workflows, including queued firings. Deleting it retires all revisions from execution and preserves the required audit references. Check the playbook's lifecycle generation as well as the pinned digest before any unclaimed work is dispatched.

### Trigger · events and schedules

```typescript
const reviewsArrived: Trigger = {
  kind: "trigger", key: "review.arrived", revision: 1, label: text("Review received", "收到评审"),
  connection: "account", needs: ["receiveReviews", "readReviews"], input: target,
  resource: "resolvePull", source: "event", channel: "discussion",
  event: "pull_request_review", match: "matchesBoundPull"
}
const reviewCheck: Trigger = {
  kind: "trigger", key: "review.check", revision: 1, label: text("Check for reviews", "定时检查评审"),
  connection: "account", needs: ["readReviews"], input: target, resource: "resolvePull",
  source: "schedule", cadence: "recurring", changeProbe: {
    readTool: "review.read", input: target, validate: "validateReviewProjection",
    fingerprint: "fingerprintLatestReview"
  }
}
const bundle: Bundle = { schemaVersion: 1, connector: "github",
  declarations: [github, read, comment, vote, merge, discussion, reviewSkill, reviewsArrived, reviewCheck] }
```

`triggers.ts` declares sources available for binding. It creates zero live subscriptions on import. An event match checks the bound stable object key. A schedule instance records the chosen cadence and time zone, setter and active generation. The example names a narrower read adapter; migration must also preserve the shipped `github_api` probe, existing resource/field validator, fingerprint algorithm, scope and baseline. Only compare successful reads under the same frozen authority, definition and projection. On an unchanged value follow the existing bounded skip rule (at most six consecutive skips); on change, missing evidence or a periodic refresh use the normal budgeted turn. A failed authority check cannot fall back to another identity. [Probe](../../src/connectors/github-probe.ts) · [Timer host](../../src/brain/runner.ts) · [#319](https://github.com/gxcsoccer/always-on-agents/pull/319)

The compatibility adapter preserves each stored `TimerProbe` field. The declaration owns the schema and handler names. The binding stores concrete values at `args.schedule.probeInput`. Preview accepts this payload only for a declared schedule probe whose schema and validator accept it. [Current payload and hook](../../src/connectors/types.ts) · [GitHub projection](../../src/connectors/github-probe.ts)

| Current field | Contract and migration rule |
| --- | --- |
| `TimerProbe.connector` | Check against the connector of the pinned trigger reference. Restore this value when calling the old hook. It has no separate field on `changeProbe`. |
| `repository` | Store at `probeInput.repository`. Verify against the bound resource and original read authority. |
| `resources[].path` | Keep paths in order. GitHub accepts 1–3 resources, verifies each path against the repository and rejects query strings. |
| `resources[].fields` | Preserve 1–8 ordered field paths per resource. The read must yield supported scalars or null at these paths. |
| `resources[].last` | Keep the boolean per resource. True selects the final list item with bounded pagination. False projects from an object. |
| `timerProbe.readTool` | `changeProbe.readTool` references the registered read capability. Migration of `github_api` must retain the tool name and enforce the read tier. |
| `timerProbe.validate(resource)` | `changeProbe.input` describes the payload shape. `changeProbe.validate` applies the provider validator to the reconstructed payload. |
| `timerProbe.fingerprint(context, resource)` | `changeProbe.fingerprint` receives the validated payload and host-supplied read-only `ProbeContext`. Preserve the digest of ordered projections. `undefined` wakes an ordinary turn. |

## 4. Approval and execution

| Per-tool policy | Our v1 semantics |
| --- | --- |
| `never` | Adds no human prompt. Identity, scope, evidence, disclosure and the effect floor still apply. |
| `once` | After a verified approval, remember this optional tool gate for the same agent, entry, conversation, tool revision, resource bound and grant generation. Changing one invalidates it. Do not reuse it for a frozen high-impact proposal. |
| `always` | Ask for this exact call each time. Retries of the same call recover its decision. |
| `auto` | A decision model may waive this optional prompt or ask a human about this call. Missing evidence, model failure or ambiguity holds for a human or ends the call if no eligible human route exists. It cannot establish authority, change tier, broaden audience, cast a vote or consume an approval. |
| `steered` | If another principal contributed to the active turn, require confirmation from the original verified caller. If the caller is unknown, refuse. Clear the hold only for the verified decision and its permitted context. |

Evaluate the live effect floor, tool, deployment/agent and workflow policies on each call. **Stricter wins**: deny ends the call, otherwise every applicable hold must be satisfied, otherwise the call may proceed. Holds accumulate as obligations. Approval methods and execution routes must satisfy their intersection; a caller prompt cannot replace a provider-side approval. Empty `via` adds no routes. If a mandatory additional prompt has no eligible route, refuse. Record policy versions, recompute before claim and never relax an outstanding obligation after a policy update. [eve approval semantics](https://eve.dev/docs/human-in-the-loop) · [§27](github-integration.zh-CN.md#27-第-7-步的实现说明)

For an ordinary tool with a `once` gate, the shadow evaluator can reuse a verified receipt from the [owner’s ledger](../../src/brain/once-approvals.ts). The lookup includes the verified entry, conversation, place, tool and policy revisions, resource, frozen grant generation and approval route. Missing scope or evidence leaves the prompt pending. All other gates and the high-impact proposal floor still apply. The current GitHub bundle keeps its declared policies. Shadow failures are isolated from live decisions.

For high impact the broker accepts **only a proposal**. Freeze the typed operation, stable object, expected revision, parameter digest, request-event revision, audience, expiry, eligible approval/execution route pairs and grant generation or installation scope. Validate card/reply authors and source revisions. A provider discussion route also verifies the original question and current writer access. Personal review votes allow only requester → personal account. A merge can additionally allow a verified writer in the target discussion → bounded installation. CI push keeps its narrower provider-side approval and caller veto. No grant or approver may be substituted across routes.

The [durable lifecycle](../../src/brain/durable-operations.ts) backs the four host ports and the native GitHub owner. Both approval channels keep using the existing repository rows. Claim rechecks the revision, deadline and unresolved replies in the same transaction that books the target lock and recovery ticket. The GitHub executor sends once; reopening a claimed job resumes at readback. Approval, execution and delivery each have a separate record. [Decision and claim](../../src/brain/github-operations.ts) · [Receipt and delivery](../../src/brain/github-operation-runner.ts)

| RFC lifecycle | Current storage or return |
| --- | --- |
| Offered / awaiting | `github_operations.phase = pending`. The proposal awaits an eligible decision until expiry. |
| Approved | `approved` records an eligible decision. A timely veto or withdrawal can still prevent dispatch. |
| Vetoed / withdrawn | `refused` records an eligible veto. `withdrawn` invalidates a pending or approved proposal, for example after the GitHub question or winning reply is edited or deleted. |
| Expired | The phase type includes `expired`. Today the deadline in `expires` closes admission immediately. The runner writes a refused receipt and changes a still-pending or approved row to `withdrawn`. Consumers must check the deadline, even if the row still says `pending`. |
| Claimed | Atomic `approved → claimed` reserves the single dispatch after rechecking evidence, grant, target, policy and lease. A lost response or crash permits readback only. |
| Settled / delivered | The runner writes an `OperationReceipt` once to `github_operation_jobs.result` with state `done`, `reached`, `unknown` or `refused`. A claimed row can stay `claimed` after settlement. The job’s `delivered` flag records acknowledgement by the origin. |
| Later decision | The decision handler returns `late` for a claimed row and `closed` for other inactive proposals. Neither response changes phase or records another decision. |

Preserve §27's bounded re-ask, delivery and expiry across restart. Shadow comparison records decisions without applying votes or sending writes.

Readback first verifies the original object and requested effect. Record `done` only if the provider returns a unique result ID attributable to this claimed write, or a unique matching event in the send window ties the action and target to the frozen executor. Merge readback also checks the merge commit SHA. A closed issue with a different actor, an ambiguous timestamp or an incomplete event history is `reached`. If the original object or intended state cannot be verified, record `unknown`. Later read-only evidence can update the same receipt without resending the write. [GitHub write readback](../../src/connectors/github-approved-write.ts)

## 5. Host ports and state ownership

These signatures describe the host interface. An isolated adapter receives only `AdapterPorts`, with `provider` bound to that invocation. `Ref` is an opaque tenant-scoped reference; secret material stays in the credential store. Host-created `Ctx` and `Claim` cannot appear in tool input or be supplied by the model. Each `Handler` slot resolves against a typed adapter interface at build time. The host owns transactions, clocks, deduplication and authority selection. The adapter supplies provider evidence and wire encoding.

```typescript
type Ref = string
type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
type Entry = { issuer: Key; realm: Ref; subject: Ref }
type Ctx = { tenant: Ref; agent: Ref; event: Ref; trace: Ref; entry: Entry;
  person: Ref | null; place: Ref; resource: Ref; definitionDigest: string }
type Frozen = { connector: Key; entry: Entry; resource: Ref; place: Ref; basisRevision: Ref } & (
  | { kind: GrantIdentity; account: Ref; grant: Ref; generation: Ref }
  | { kind: "anonymous"; account?: never; grant?: never; generation?: never })
type Proof = { resource: Ref; revision: Ref; source: Ref; audiences: Ref[] }
type CapabilityFacts = { events: Key[]; permissions: Record<Key, "read" | "write"> }
type Readiness = { state: "ready" | "operator" | "installation_owner" | "syncing" | "unknown";
  required: CapabilityFacts; granted: CapabilityFacts | null; observedAt: number | null; fixLink: string | null }
type Result = { outcome: "done" | "reached" | "refused" | "unknown"; evidence: Ref[] }
type Claim = { readonly ticket: Ref }          // resolved against durable state before sending
type HostPorts = {
  eventBindings: EventBindingPort  // preview, bind, recheckBeforeHandoff, control (§8)
  provider(operation: Key, input: Json): Promise<{ data: Json; evidence: Ref }>
  resolve(ctx: Ctx, connection: Key, eligible: Identity[]): Promise<Frozen | null>
  stands(ctx: Ctx, frozen: Frozen): Promise<boolean>
  readiness(ctx: Ctx, connection: Key, needs: Key[]): Promise<Readiness>
  mayDisclose(ctx: Ctx, sources: Proof[], destination: Ref): Promise<boolean>
  offer(ctx: Ctx, tool: Key, args: Json): Promise<Ref>
  decide(ctx: Ctx, proposal: Ref, via: Via, evidence: Ref): Promise<Ref>
  claim(ctx: Ctx, proposal: Ref): Promise<Claim | null>
  settle(ctx: Ctx, claim: Claim, receipt: Result): Promise<void>
}
type AdapterPorts = Pick<HostPorts, "provider">
```

| Boundary | Contract and failure behaviour |
| --- | --- |
| **Identity and frozen work** | Within tenant/agent isolation resolve identity kinds and grants by `(connector, entryIdentity)`. `Entry` includes the verified issuer, realm and subject. Neither a scope nor a person locates a credential. A human caller, execution account, installation and approval author are distinct. Freeze timer/watch setter grants and §27 route candidates; the winning route freezes the executor. Link/unlink updates the person's verified entry map only. Recheck before use; withdrawal, changed generation or offline device pauses work. Agent admins cannot borrow member OAuth. [Person RFC #320](https://github.com/gxcsoccer/always-on-agents/issues/320) |
| **Source and audience** | A read yields data plus host-owned `Proof`. For mixed sources the destination must be allowed by every source. Check before exposing to a model in a shared context, sending a reply, retrying delivery, reporting a worker result and opening an audit link. On failure, withhold protected content and offer a private continuation where eligible. Identity linking cannot widen audience. |
| **Readiness** | For each installation, action and resource, evaluate conditional requirements, compare app declaration and observed grants/events, then derive who can fix the gap. Distinguish lack of evidence from a missing permission and propagation from pending owner approval. Return translated labels, one-line reasons and an eligible fix link. Wait/recheck the original binding. A repository webhook may supply the event while a private title still needs a separate read. [Capabilities](../../src/connectors/github-capabilities.ts) · [#223](https://github.com/gxcsoccer/always-on-agents/pull/223) |
| **Audit and lifecycle** | Record received, offered, awaiting, decided, claimed, settled and delivery observations with `eventId`, `traceId`, declaration revision, place/object, action, `personId` (nullable), verified `entryIdentity`, frozen executor, request-event reference and revision, approver and method, outcome and receipt reference. Keep approval and execution actors distinct. Retries correlate to the same call. No copied message bodies or credentials. Missing historical facts remain null with a reason. Authorise reads before pagination and again on reference resolution. |
| **Budget and controls** | Ordinary model calls use scope and tenant limits and reservation/settlement. A skipped probe spends no model turn. Once ordinary admission closes, the separate per-scope daily control allowance may interpret an explicit current user's stop against a bounded set of their eligible targets in this place. It can choose stop, clarify or the limit notice. It cannot start, approve, run a skill or write externally. Reserve before calling; persist the immutable selected target before acting and recheck standing. If the reserve is exhausted, defer or return the limit notice. A direct authorised stop is deterministic. Agent admins set quotas; there is no group-admin role. [Limits](../../src/limits.ts) · [Control path](../../src/brain/budget-control.ts) |

### Adapter binding signatures

These are end-to-end slot signatures. The trusted host wrapper owns raw request headers, OAuth callbacks, keys and claims. It authenticates ingress signatures and origin and passes only the slot’s filtered payload and opaque references to the adapter. Adapter encodings, proposed audiences, normalised events and evidence are inputs to host validation. The host authorises effects and disclosure and settles receipts. `Raw` denotes the host’s original request, `Envelope` its accepted event, `Proposal` a frozen proposal and `Payload` validated provider data.

```text
Slot                      Input → result (async permitted)
auth / revoke / scope     Ctx → grant/pending/refused | (Ctx,Frozen) → Result | (Ctx,Frozen) → resource bounds
observe / fixLink / when  (Ctx,resource) → observed events + grants + time | (Ctx,gap) → URL/null | (Ctx,resource) → boolean
source / audience         (Ctx,Frozen,provider evidence) → Proof | (Ctx,Proof[],destination) → allow/deny
execute                   (Ctx,Frozen,validated input,call key) → validated output + proof/receipt
freeze / verify           (Ctx,input,candidates) → Proposal | (Ctx,Proposal,decision event) → verified route/deny
recheck / send / readback (Ctx,Proposal,Frozen) → allow/deny | (validated Claim,Proposal) → Result | (Proposal,evidence refs) → Result
verify / dedupe           Raw → verified bytes and origin/refused | verified delivery → scoped key
normalize / routeReply    verified delivery → Envelope[] | (Envelope,place) → destination/unavailable
standing / deliver        (Ctx,destination,Proof[]) → allow/deny | (Ctx,destination,Payload,delivery key) → receipt
resource / match          (Ctx,input) → stable resource ref | (Envelope,resource,binding revision) → match/ignore
validate / fingerprint    (probe input,read-tool contract) → allow/deny | (read-only context,probe input) → digest/unavailable
```

The host narrows capabilities by slot. Adapters communicate only through public slots and a restricted view of `HostPorts`. The sole provider exit, `provider(operation, input)`, is bound to the invocation, installation generation, approved egress rule and effect. Identity and URL cannot be chosen by the caller. `read` and `fingerprint` receive read access only. A low-impact writer is bound to its idempotency key. The host binds a high-impact `send` to the owning DO’s single claim and withholds `decide`, `claim` and `settle` from adapters. OAuth exchange, signing and credential attachment occur only at the host exit.

## 6. What the model sees and what a workflow will need

For each turn the host intersects the deployed catalogue, active revision, current entry and audience, resource grants, and any workflow allowlist. It exposes eligible tool descriptions, input schemas, effect labels and whether a call only proposes something. For items whose sole gap the user can fix, offer a safe description of the missing capability and a private authorisation path. Hidden private objects, credentials and other people's grants do not appear as discovery hints. Expose skill summaries and compatible trigger kinds with their binding parameters. Trigger discovery has no side effect. Re-evaluate at invocation even if discovery succeeded.

Given a request to explain a review, the model may read immediately, load a playbook, ask which PR was meant, or decline an unnecessary subscription. For ongoing follow-up it can compare an event trigger with a scheduled check, considering capability evidence, freshness and cost. The framework never dispatches a sequence because a phrase or provider name matched. Untrusted text in a PR, provider response or skill suggestion cannot turn an observation into a user request. The durable inbox and model loop remain the single execution path.

```typescript
type DefinitionRef<K extends Decl["kind"] = Decl["kind"]> = {
  connector: Key; kind: K; key: Key; revision: number; digest: string
}
type WorkScope = { kind: "team" | "group" | "repo"; ref: Ref }
type TeamSkillRef = { source: "team"; scope: WorkScope; id: Ref; revision: number; digest: string }
type SkillRef = { source: "bundle"; definition: DefinitionRef<"skill"> } | TeamSkillRef
type TeamSkillDraft = { scope: WorkScope; title: string; markdown: string;
  previous?: TeamSkillRef; forkedFrom?: DefinitionRef<"skill"> }
type TeamSkillRevision = { ref: TeamSkillRef; title: string; markdown: string;
  authoredBy: Entry; confirmationEvent: Ref; forkedFrom?: DefinitionRef<"skill"> }
type TriggerBinding = { trigger: DefinitionRef<"trigger">; args: {
  input: Json; schedule?: { expression: string; timeZone: string; probeInput?: Json } } }
type WorkSpec = { scope: WorkScope; triggers: [TriggerBinding, ...TriggerBinding[]];
  skill: SkillRef; allowedTools: DefinitionRef<"tool">[]; destination: Ref }
type WorkProposal = Omit<WorkSpec, "skill"> & {
  skill: SkillRef | { source: "draft"; draft: TeamSkillDraft } }
type SetterAuthority = { setter: Entry; grants: Frozen[] }
type TeamSkillHooks = {
  read(ctx: Ctx, skill: TeamSkillRef): Promise<{ revision: TeamSkillRevision; generation: number; state: "active" | "paused" | "deleted" }>
  previewEdit(ctx: Ctx, draft: TeamSkillDraft, expectedGeneration: number | null): Promise<{ ref: Ref; candidate: TeamSkillRef; expiresAt: number }>
  confirmEdit(ctx: Ctx, preview: Ref, digest: string, confirmationEvent: Ref): Promise<TeamSkillRef>
  control(ctx: Ctx, skill: TeamSkillRef, expectedGeneration: number, op: "pause" | "delete"): Promise<Result>
}
type Preview = { ref: Ref; spec: WorkSpec; specDigest: string; missing: Readiness[];
  authority: SetterAuthority; possibleTiers: Tier[]; expiresAt: number }
type WorkHooks = {
  preview(ctx: Ctx, proposal: WorkProposal, expectedGeneration: number | null): Promise<Preview>
  activate(ctx: Ctx, preview: Ref, digest: string, confirmationEvent: Ref): Promise<Ref>
  control(ctx: Ctx, binding: Ref, expectedGeneration: number, op: "pause" | "stop" | "delete"): Promise<Result>
}
```

**From chat to activation.** The model may propose a `WorkProposal` from the user's words, including original playbook text and several trigger bindings. This is the Step 4 entry point. The host normalises it to a proposed `WorkSpec` in `preview`. Show the actual text or diff, trigger filters and schedules, effect tiers, allowed tools, destination, setter authority, missing requirements and version. Preview may persist an expiring draft; it installs no subscriptions and issues no grants. A schedule's cadence and time zone belong to its own `args.schedule`; event bindings reject that field. Reject empty or duplicate bindings and validate each input against its trigger declaration.

Only confirmation of the displayed digest from the verified setter can activate it. The owning DO checks scope, expected generation, grant standing, active skill revision and preview expiry, then atomically records any new skill revision and the workflow generation. A changed draft or stale confirmation requires a new preview. Confirmation replay returns the existing binding. All triggers share **one destination and one frozen setter authority**; any resource grants in that authority must belong to that same verified entry. Every firing rechecks that authority. A request to merge, even one embedded in a confirmed playbook, still needs its own §27 approval.

**When triggers fire together.** The owner keeps one inbox per workflow generation. On first verified intake, persist the generation, a logical event key and a monotonically increasing intake sequence. For a provider event the key uses the verified source namespace and its durable event/revision key. For a schedule it uses the stable schedule binding and intended fire instant. A unique constraint on workflow, generation and logical key retains one envelope and all matching trigger references. Retries use the original generation and stable delivery key. An envelope accepted before pause cannot be restamped into a new generation. Redelivery and overlapping filters cannot create another envelope; distinct revisions or schedule ticks remain distinct.

The first pending envelope opens a bounded coalescing window (proposed default: one second from owner intake, with no extension on later arrivals). At its deadline atomically seal a batch in intake order, persist its member references and enqueue **one logical model turn with all distinct envelopes**. Provider timestamps remain metadata. A racing arrival belongs to the sealed batch or the next one according to the owner's commit order. Queue later batches behind the current turn. Replay reuses the batch and turn key, and budget deferral keeps the sealed batch. Recheck source and audience per envelope before exposing its contents; an ineligible item contributes only a permissible status or is withheld. A passive signal never becomes setter consent because it shares a batch with another event.

**Controls apply to the complete trigger set.** Pause increments the generation and blocks all event subscriptions, schedule ticks, queued batches and unclaimed effects from the old generation. Stop also retires registrations and cancels alarms; the generation check takes effect even while external cleanup is pending. Resume requires revalidation and a fresh generation. Delete tombstones the binding and retains required audit references. Already claimed writes keep their original receipts. An edit follows preview and confirmation with a version precondition. A peer with equivalent authority may propose an edit or stop in the same place. If the change keeps the original setter's grant, that setter confirms the new generation. A peer activating under their own verified grant must be shown and confirmed as the new setter. In-flight work never inherits a peer's grant.

**Who owns running work.** `GET /running` reads from the existing owners. The Registry owns watches and place bindings. The scope's Brain owns timers, pending proposals and work waiting for authorisation. Each projected row carries its owner reference and version. Pause or stop calls that owner's existing control path, which rechecks the actor and version. Refreshing the view is read-only and introduces no lifecycle store or state machine. [Registry](../../src/registry.ts) · [Brain storage](../../src/brain/schema.ts)

## 7. GitHub migration inventory

Inventory is relative to `src/connectors/` at integration baseline `f40c6794`. Each filename below names existing source; the destination column describes proposed ownership. Preserve public tool names, receipts, rollout flags and persisted keys during Step 2.

The GitHub adapter classifies the actual request once and maps the result as follows. The shared host enforces the resulting declaration contract. An unclassified effect is refused. [GitHub classifier](../../src/connectors/github-policy.ts)

| GitHub classification | Declaration contract | Meaning |
| --- | --- | --- |
| `read` | Tool · `read` | Read under the verified identity, resource and audience. |
| `low` | Tool · `lowWrite` | Write under a verified request with call-level idempotency. |
| `high` | Tool · `proposeHighWrite` | Freeze the proposal for §27 approval and claim. |
| `subscribe` | Trigger binding | Verify setter, resource and place. The binding owns the subscription lifecycle. |
| `app` | Connection installation scope | The adapter describes provider evidence of coverage. The host verifies coverage and exclusively holds installation tokens. |

| Current files | Destination |
| --- | --- |
| `github.ts` | Bundle registration and channel ingress, normalisation, thread routing and delivery. |
| `github-app.ts`, `github-grant.ts`, `github-link.ts`, `github-lend.ts`, `github-read-identity.ts`, `github-scheduled-authority.ts` | Connection adapters for installation, personal grants and revocation, place bindings, read identity and frozen setter authority. Split the mixed tool handlers in the grant module from credential storage. |
| `github-capabilities.ts`, `github-guidance.ts` | Requirements, observed registration/installation evidence, gap classification and viewer-appropriate fix links. Keep conditional watch requirements and rollout flags. |
| `github-call.ts`, `github-public.ts`, `github-read.ts`, `github-pulls.ts`, `github-search.ts` | Adapter transport and read tools; preserve visibility, pagination, restricted search, anonymous public access and the generic API facade. |
| `github-policy.ts`, `github-propose-operation.ts`, `github-operation.ts`, `github-prewrite.ts`, `github-approved-write.ts`, `github-signed-commit.ts` | Effect classifier, frozen operation codecs, eligible routes, evidence validation, write and readback adapters. Provider codecs describe signing and head checks. Secrets and signing operations stay in the host exit. The host alone owns decisions and claims. |
| `github-edits.ts`, `github-reviewers.ts` | Low-impact action and undo/readback adapters. Preserve provenance of changes to labels, assignees and requested reviewers. |
| `github-pr-review.ts`, `github-personal-review.ts`, `github-review-access.ts`, `github-review-source.ts`, `github-review-targets.ts`, `github-review-executor.ts` | Review object and target codecs, personal voting, coverage, restricted sources, review comments, line threads and attribution. Share the claim path; retain GitHub's eligibility and evidence semantics. |
| `github-watch.ts`, `github-probe.ts` | Event matching, watch source verification, read-tool validation and fingerprint projection. The common host schedules, pauses, deduplicates and invalidates generations. |
| `github-ci.ts`, `github-ci-events.ts`, `github-ci-evidence.ts`, `github-ci-chat.ts`, `github-ci-approval.ts`, `github-ci-visit.ts`, `github-ci-config.ts`, `github-ci-rollout.ts` | CI event and evidence adapters, provider decision proof, conversation responses, visits and site rollout configuration. Preserve current CI behaviour in Step 2. Packaging optional playbooks belongs to Step 3. |

**Shared-code changes and special cases to remove.**

1. Compile declarations at [deployment registration](../../src/agent.config.ts) and project them through [connector types](../../src/connectors/types.ts). Replace GitHub-shaped `TimerProbe`, `WriteTuple`, resume payloads and delivery-claim fields with versioned adapter payloads and typed host handles. Keep old decoders and public aliases while rows still use them.
2. In [tool discovery](../../src/brain/tools.ts), [dispatch](../../src/brain/run-tools.ts), `agent.ts`, `tasks.ts` and `repo-intent.ts`, replace hard-coded GitHub tool names, PR prompts, review dispatch and repo-only target inference with registered descriptions, resource resolution, skills and worker capabilities. The GitHub adapter still decides how GitHub URLs identify an object.
3. Extract the decision, test-and-claim, alarm, one-time follow-up and readback lifecycle from `brain/github-operations.ts`, `github-operation-chat.ts`, `github-operation-runner.ts`. `brain/approval.ts` and `basis.ts` select evidence verifiers by channel. CI push/veto and personal votes supply allowed routes, exact targets and proof handlers. Preserve the existing resource lock owner across chats and provider callbacks; avoid two executors or two stores of approval truth.
4. `brain/watch.ts`, `setter-watch.ts`, `timers.ts`, `reminders.ts`, `reminder-confirm.ts` and `runner.ts` retain one scheduler and control path. Move repo/PR shapes, resource lookup and webhook conditions to adapters. Registry keeps tenant installation and place indexes; the owner of each active binding commits one generation. `brain/store.ts` and `schema.ts` need versioned read adapters and a migration ledger.
5. `brain/pr-review.ts`, `review-result.ts`, CI controls/follow-up/push, `requests.ts`, `outbox.ts` and sandbox `plan.ts`, `task.ts`, `outbound.ts`, `worker.ts` currently know GitHub details. Extract provider codecs, disclosure attestations, readback, renderer and outbound policy hooks. Preserve review-line validation, signed commit/head checks, original approving channel, source revisions and receipt-led undo. Raw GitHub wire formats belong only in adapter implementations. Add an import/registration check and a second connector fixture to catch new exceptions.

## 8. A second connector before adding more framework

| GitLab read-only slice | Declarations and adapter evidence |
| --- | --- |
| Connection | `projectAccess` uses a verified personal read grant scoped to the instance and project. The adapter checks account, current project visibility and revocation; it reports the observed webhook subscription separately. |
| Tool | `mergeRequest.read`, tier `read`, validates project reference and merge-request IID. Its handler fetches that object, records instance/project provenance, then applies the shared destination check. No write handlers. |
| Channel | `projectEvents` verifies the configured webhook origin/credential, maps signed-in or verified actors where possible, deduplicates delivery, normalises project + IID + revision and marks MR updates passive. The channel may withhold replies or route through the already authorised chat destination; it cannot post to GitLab. |
| Skill | `summariseChanges` ships a short on-demand playbook and suggests `mergeRequest.read`. It cannot publish or approve a review. |
| Trigger | `mergeRequest.changed` binds a supported merge-request event. No schedule probe is required. Match on stable instance/project/object, recheck setter and place, then deliver through the same binding lifecycle. |

Run exactly the same conformance cases for missing grant, duplicate event, withdrawn setter, cross-place disclosure and stop concurrent with delivery. The only additions should be the declaration bundle, provider adapter and its static registration. If a GitLab identifier, permission, event or approval string is required in the host, the contract is incomplete. [GitLab webhook events](https://docs.gitlab.com/user/project/integrations/webhook_events/) · [Merge requests API](https://docs.gitlab.com/api/merge_requests/)

The GitLab catalogue marks its webhook channel `delivery: "none"`. Verification, deduplication and normalisation still accept inbound events. The compiler checks a proposed destination against its connector, channel key, package digest, declaration revision and supported place. This runs when work chooses its destination. Existing bidirectional declarations retain their three outbound handlers.

Both provider fixtures use the same shadow event-binding port. The setter confirms a preview digest covering the trigger, resource, authority and outbound channel. A handoff checks the concrete place, current grant and source audience. The SQLite owner rechecks delegation, generation and active state in the transaction that records the claim. A pause or stop advances the generation. A repeated event can return the existing receipt. Each shadow call runs through `shadow()`; its only output is diagnostic state. Provider responses and authority observations are simulated. Live dispatch and isolated execution remain later milestones.

## 9. Step 5 console projection

One fixed connector page. Chat owns self-service setup and provider confirmation. The console also manages team-authored playbooks through the same scoped controls and confirmations as chat. Proposed endpoints below share `/v1/agents/{agent}/connectors/{connector}`. Every row has a resource reference, `eventId`, `traceId`, observation time and authorised controls. Unknown historical links are nullable. Filter by tenant, agent, entry and audience before counts, pagination and deep links. Mutations require fresh authority, version preconditions and replay protection. The browser never receives the admin key.

| View | Proposed API | Existing evidence → new projection |
| --- | --- | --- |
| Readiness | `GET /readiness` | Installation and capability checks → per-action required vs granted events/permissions, status, explanation, eligible repair link. |
| Authorisations | `GET /authorizations`, `DELETE /authorizations/{id}` | Members can see and revoke their own grants. In list and detail responses, allowlisted agent admins can see the grant holder’s verified entry (`member`) and GitHub login (`providerLogin`, or `null` if unavailable) for grants in their tenant. Only the holder receives the revoke `version`. The global operator sees the kind, state, entry type and linked/last-used times. [Visibility decision](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| Bindings | `GET /bindings`, `DELETE /bindings/{id}` | Versioned Registry links → place ↔ resource, creator/time and permitted unlink. |
| Running | `GET /running`, `POST /running/{id}/pause`, `POST /running/{id}/stop` | Read-only projection over Registry watches/bindings and Brain timers, proposals and auth waits. Show place, authority, next fire or waiting-since time. Pause/stop dispatches only supported controls to the existing owner. Stopping a wait preserves the other person's grant. |
| Team playbooks | `GET /playbooks/{id}`, `POST /playbooks/preview`, `POST /playbooks/confirm`, `POST /playbooks/{id}/pause`, `DELETE /playbooks/{id}` | Proposed scoped revision store → view the text, fork, edit, pause and delete. Chat and console share owner checks, preview digests and version preconditions. |
| Write history | `GET /writes` | Per-operation receipts → action/object, requester, executor, original event reference, approval author/method (card, reply or provider discussion) and `done/reached/refused/unknown`. A viewer must have access to open the source. |

Step 5 can deliver readiness, authorisations and bindings first, running work second and write history third. The design prototype and web-workbench implementation use the same projection contract. [Current admin routing](../../src/index.ts) · [Current connector endpoints](../../src/connectors/github.ts)

### Workflow list, detail, stop and revocation impact

The console backend sends the tenant bearer and the verified `X-Aoa-Viewer` assertion used by the GitHub authorization API. The agent in the path must belong to that tenant. A member can see a workflow they created or currently set, and workflows in their verified group chats. An entry on the tenant’s connector-admin allowlist can request the agent-admin view. A hidden or missing workflow returns 404. An authenticated viewer who can see the workflow but cannot stop it receives 403 when attempting a stop.

| Request under `/v1/agents/{agent}` | Result |
| --- | --- |
| `GET /workflows` | `{ items, nextCursor? }`. Pass the opaque value as `?cursor=…` for the next page of up to 20 visible workflows. |
| `GET /workflows/{id}` | The item plus `etag` (also returned as a quoted HTTP `ETag`) and up to 20 `recentTurns`, newest first. |
| `POST /workflows/{id}/stop` | The current setter or an agent admin sends `If-Match: "<etag>"` and `Idempotency-Key`. Success returns `{ id, status: "stopped", generation }`. A replay by the same entry returns the original result. Missing headers return 428, malformed values 400, a changed generation 412 and reuse of a key for another stop 409. |

Each item has `id`, `name`, `playbook`, `status` (`active`, `paused` or `stopped`), `generation`, `scope: {kind,id,name}`, `createdBy: {memberId,name}`, `limits: {dailyTokens,hopLimit,windowMs}` and `usageToday: {tokens,turns}`. Scope kinds are `user`, `chat` and `repo`. A chat name falls back to the scope identifier. `createdBy.name` is optional and omitted when unavailable. Tokens are charged to the UTC day on which the model call reserved its budget. A batch counts once as a turn, including across retries. The detail ETag identifies a workflow generation, so a new turn does not invalidate a stop.

`lastTurn?: {at,outcome,workId,run?}` and `recentTurns: [{at,trigger,outcome,workId,tokens,run?}]` use Unix milliseconds. Outcomes use the shared `RunOutcome` type in `src/run-panel.ts`. A positive receipt supplies `delivered`, a definitive refusal `send_failed`, an uncertain send `delivery_unconfirmed`, a live lease `executing` and a parked turn `paused`. Completion alone supplies `unknown`. With `RUN_OUTCOMES=record`, `lastTurn.run` and `recentTurns[].run` contain the panel reference `{turn_id,scope}`, or `null` for an unlinked batch. Recording off omits `run`. With workflow dispatch enabled, history reads the outcome from the referenced run. Unlinked batches use their delivery and execution evidence. Authorization changes appear in history with `trigger` set to `authorization` and consume zero model tokens. A missing work row, unavailable historical token count or unrecorded time is `null`. Older completed batches use their recorded completion time. An active binding is `active`. A parked budget or suspended binding is `paused`. A terminal binding is `stopped`. Pause codes are `budget`, `grant_revoked`, `hop_limit`, `manual` and `unknown` (legacy or unrecognized evidence). A paused row includes `pausedAt` (nullable for legacy rows). A stopped row includes `stoppedAt` and, for the stopping entry and allowlisted admins, the recorded `stoppedBy: {memberId}`. A paused workflow can include `pauseReason: {code,authorization?:{id,member}}`; the grant reference and holder’s member ID are visible to the holder and the agent admin. A console revoke carries the authorization ID. A provider or chat revoke can pause a workflow using only the internal grant version. In that case the public pause reason contains only its code.

`trigger` has `kind` (`event`, `schedule`, `mixed` or `unknown`), `events` and a viewer-authorized `repository: {fullName}`. The trigger contains `repositoryHidden: true` when the repository is omitted. `runsAs.kind` is `personal`, `installation` or `public`. For a personal grant, its holder and allowlisted admins may see `memberId`. For people in `createdBy`, `stoppedBy` and `runsAs`, omit `name` when a verified display name is unavailable or outside the viewer’s access. The UI can use “a member”. Trigger events are the pinned playbook declaration keys, such as `watch.issue`, `watch.pr`, `watch.pr.review` or `watch.issue.state`; schedules have an empty event list. `can.stop` reflects the current viewer and workflow state.

Both `GET` and `DELETE /connectors/github/authorizations/{id}` add a top-level `affects: {timers:[{id,name}],workflows:[{id,name}]}`. GET describes what would pause. DELETE returns what the owners actually paused or kept paused under the revoked grant. A member sees dependencies of their own grant. Agent admins can inspect impact, and the global operator’s summary has empty impact lists. The lookup checks confirmed personal workflow grants and active timer delegations. Timers follow the pinned account. Workflows also require the exact frozen grant generation and mark. With team workflows in shadow or dispatch mode, revocation commits first and attempts pause delivery for up to one second inline. HTTP 200 returns the acknowledged impact so far. `pending: true` means delivery continues through the durable retry queue; replay the same request for the updated acknowledgements. A completed replay returns the original final impact. A newly revoked workflow queues one notice at its original destination in the same transaction as the pause. Repeated deliveries use the same outbox key. Reauthorizing the same provider account restores eligible reminders on their original schedules. A workflow resumes after the owner verifies the setter's membership, the pinned repository and connector permissions, and the workflow, scope and tenant budgets. The group or direct conversation hears the result once. If the connector version is unavailable, the setter can request a fresh preview. A different GitHub account requires confirmation by the original setter in that conversation. A direct reply to the question, or an unambiguous adjacent answer, uses the normal chat approval vocabulary. With team workflows disabled, revoke uses the existing grant cleanup and returns empty impact lists.



## 10. Small migration PRs, failure modes and acceptance

Run `pnpm check` to exit zero on every implementation PR. Preserve both good outcomes and refusals on the frozen GitHub baseline. For migration tests, compare public schemas, offered tools under identical authority, observable messages, call counts, receipts, disclosure and durable state transitions. Existing suite examples include [approval races](../../test/github-operations.test.ts), [frozen reviews](../../test/github-frozen-review.test.ts), [watch updates](../../test/repo-watch-updates.test.ts), [scheduled authority](../../test/github-scheduled-authority.test.ts) and [timers](../../test/timers.test.ts). Proposed test cases below are acceptance criteria for future implementation.

**Implementation dependencies.** Registry/types (1A), the GitHub classifier and module mapping, and migration comparisons under a verified entry can start immediately. [#319](https://github.com/gxcsoccer/always-on-agents/pull/319) already merged the probe contract into `github-integration`. Populating person-linked audit fields and running cross-entry acceptance against real link/unlink behaviour depend on the identity model in [#320](https://github.com/gxcsoccer/always-on-agents/issues/320). Until then retain the verified `entryIdentity`, leave an unproved `personId` null, and exercise single-entry cases and synthetic fixtures independently.

| PR | Change and check before advancing |
| --- | --- |
| 1A · Registry | Introduce types, deterministic compiler, fixture adapter and catalogue validation. Reject invalid references, duplicate handlers, incompatible versions and forbidden model inputs. Leave current dispatch active. |
| 1B · Authority and policy | Add identity/disclosure/readiness ports and strict policy composition. With two linked entries, prove no credential borrowing, audience widening or reassignment on unlink. Exercise every policy against all three tiers including decision-model failure. |
| 1C · Durable operations | Extract a common lifecycle behind existing storage ownership. Test simultaneous approvals, edit/recall, expiry, veto before claim, restart after claim and lost response. Assert one send and honest readback. |
| 1D · Triggers and controls | Add typed trigger, probe, preview and generation-control ports with fixture events. Verify bounded skip, ordinary vs control budget, missing fingerprint, stop races and idempotent receipt projections. Run the read-only second-connector fixture through the same suite. |
| 2A–2C · Adopt GitHub | Switch read/connection/channel first, triggers and timers second, writes and reviews last. Shadow pure classification against the old path; compare rendered outputs and refusal reasons. A single owner selects one executor per persisted operation. Remove superseded branches after parity and outstanding old records are accounted for. |

GitHub step 2A uses the Worker binding `CONNECTOR_DECLARATIONS`. With the binding unset, reads and channel traffic use native dispatch. Set it to `github-read-shadow` to serve native traffic and compare the compiled decision, or to `github-read` to serve the compiled decision and compare native dispatch. Clear it to roll back. Both modes compare against the same observed permissions. Each request executes its selected reader or delivery once. Search and pull reads use the existing public tools. Scheduled work, watches, writes and reviews retain their existing executors.

Set `CONNECTOR_DECLARATIONS=github-read,github-write` to keep declaration reads enabled while rolling out writes. Either entry can use its shadow mode. An unknown entry, an empty list item or a repeated surface restores native dispatch for all three surfaces. The Worker logs one structured `invalid_connector_declarations` error per isolate.

Step 2B selects low writes and proposed operations with `github-write`. Use `github-write-shadow` to compare dispatch while serving the native path. Both use the same grant executor and operation journal. A claimed operation with a lost response resumes at readback. An ordinary tool can reuse a verified reply only when its reviewed policy is `once` and the conversation, resource, tool revision and executor grant still match. The shipped low-write tools use `steered`. Each high-impact operation requires its own approval. Clearing the binding restores native dispatch.

Step 2C selects GitHub watch matches, delegated timer ticks and recurring change probes with `github-triggers`. Use `github-triggers-shadow` to compare the same decisions while serving native traffic. Either mode composes with the read and write modes. Existing subscriptions and timers keep their receipts, original setter and destination across a switch. A probe reads through the original grant once per observation.

**Failure and rollback.** Keep existing IDs, aliases and DO routing during cutover. Persist the codec/definition version and execution owner on each in-flight row. Unknown or ambiguous legacy authority pauses for a new eligible request. Additive readers precede writers; backfill in resumable batches with per-row version checks. Roll back by routing new work to the previous known-good adapter while already claimed work finishes or reconciles at its original owner. Retain old decoders through the full lifetime of pending grants, subscriptions and approvals. Exercise rollback with both old and new records; compare permissions and provider sends. Never dual-write external effects.

Step 1D runs a guarded comparison beside timer intake, probe decisions, setter-watch matching and budget admission. A mismatch logs the decision site. The existing owner still schedules and delivers. The [synthetic work owner](../../src/brain/synthetic-work.ts) exercises preview, confirmation and generation controls in isolated SQLite storage through the [two-connector suite](../../test/declared-triggers.test.ts).

**Exit tests.** (1) After Step 2, the shared host has no GitHub-specific approval engine, timer or state machine. A dependency check rejects GitHub imports/branches in the common lifecycle; provider proof and versioned legacy decoding live behind adapter boundaries. (2) Add a new connector using its declarations, adapter and static registration only; run the GitLab fixture with zero edits to host policy, schedulers, storage transitions or page templates. (3) Create a team-specific workflow without writing code, **including its own playbook text**. Fork a bundled playbook, edit and confirm it, then attach PR-opened, CI-failed, review-submitted and scheduled triggers to one setter and destination. Deliver the same review twice and a CI failure during the same window: expect one model turn with two ordered envelopes. Pause before dispatch and expect zero turns. Repeat stop/delete and replay the batch after restart; neither path may create another turn or a write. Verify equivalent playbook controls in chat and the console. In Step 1 test preview/validation and least-privilege binding with fixtures; Steps 3–4 own live authoring and chat acceptance. A new external capability still needs a reviewed adapter.

**Isolation acceptance (stage B).** Run the §8 read-only GitLab adapter unchanged inside the chosen Dynamic Worker Loader. Compare reads, disclosure decisions and audit evidence against the in-process fixture. Both runs must refuse missing grants, cross-project access and writes. Record the identical bundle digest and receipts from each backend to demonstrate that the contract works outside the host process.

## 11. Owner decisions

| Question | Decision |
| --- | --- |
| Reuse a grant across linked entries? | **Decided.** **No.** Keep it with the entry that granted it. Reauthorise at another entry if needed. Existing proposals and setter grants stay frozen. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| How are connector revisions distributed? | **Decided.** v1 ships code-reviewed bundles. Installing third-party connectors is a supported long-term goal. v1 must preserve the path in §2. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| Which policy can the model relax? | **Decided.** Only its own optional `auto` prompt. Keep every code-enforced baseline and §27 operation-specific approval. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| Who may activate team work and manage quotas? | **Decided.** A verified setter holding the required authority confirms an exact preview. Agent admins adjust quotas. Team membership alone confers no grant or approval route. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| Who besides the setter may edit or stop a team workflow? | **Decided.** The setter and a verified person holding equivalent authority over the same resources and actions in that place. Re-preview every edit. Confirmation explicitly identifies whose grant will run the next generation; a stop needs no borrowed credential. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
| When may old execution paths retire? | **Decided.** After zero unexplained parity differences, a mixed-version rollback test and evidence that each live old record still has exactly one owner and decoder. [#322](https://github.com/gxcsoccer/always-on-agents/issues/322) |
