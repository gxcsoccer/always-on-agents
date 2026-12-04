# RFC · How a connector describes its capabilities to the agent and the console

[简体中文](connector-manifest.zh-CN.md) · Design proposal · First connector: GitHub

A user asks in chat, “Watch this PR and tell me when a review arrives.” The agent can choose a subscription, explain a missing permission and continue when it becomes available. Later, “Approve this PR for me” requires explicit consent for that vote even if the subscription already works. On a single connector page the user can see who authorised each action, where it runs and what happened.

Each connector would ship a versioned manifest. The model chooses actions, sequences work and asks questions. The runtime uses verified events to establish who may read or write, and where a result may be disclosed. Installing a connector makes its capabilities discoverable. Design owns the interaction prototype and web-workbench owns the console implementation. This proposal describes their contract.

## 1. What eve contributes

| What eve documents | What we would adopt |
| --- | --- |
| A project can start with one agent. Files declare tools, external connections, conversation channels and on-demand skills. Connections may carry app or user credentials while exposing callable tools to the model. | Keep chat as the default entry point. Developers can contribute actions, event sources or skill instructions that reference the same manifest. Each extension fits the existing user experience. [Getting started](https://eve.dev/docs/getting-started) · [Connections](https://eve.dev/docs/connections) · [Tools](https://eve.dev/docs/tools) · [Channels](https://eve.dev/docs/channels) · [Skills](https://eve.dev/docs/skills) |
| The GitHub channel can start work from discussions and CI events, reply in the source thread and subscribe to events. | Declare event origin, thread and permitted audiences separately. A CI update can wake a subscription. A write needs a verified request or decision from a person. [GitHub channel](https://eve.dev/docs/channels/github) |
| Approval helpers can omit a prompt (`never`), remember a tool approval for the session (`once`), ask on every call (`always`), let a model decide whether to ask (`auto`), or ask the caller after others join a turn (`steered`). Agent-wide policy can add gates. | Combine policies by keeping the stricter result. The model may ask for another confirmation. Session approval, model judgment and a later participant's message cannot approve a future high-impact write. [Human-in-the-loop](https://eve.dev/docs/human-in-the-loop) |
| `eve add` installs integration files and dependencies from a shadcn-format registry. Instrumentation can consume lifecycle events and configure which content and redactions a destination receives. | Ship reviewed manifests with their adapters first. Lifecycle records carry structured references and outcomes. Executors supply evidence of external effects. Future distribution can evolve separately without allowing a chat request to install remote code. [Add integrations](https://eve.dev/docs/install-integrations) · [Instrumentation](https://eve.dev/docs/observability/instrumentation) |

## 2. Manifest and execution contract

The manifest states what a connector **can** support. Installation evidence shows what a particular installation has. The runtime checks what remains available for this request. The console must distinguish these three things. Proposed fields follow.

| Declaration | Contents and consumers |
| --- | --- |
| `schemaVersion, connector, identityKinds` | Stable connector key, compatible schema version, supported identity kinds, execution location and revocation mechanism. An app installation acts only on covered resources. Personal OAuth binds a verified entry identity to a provider account. A local login acts only on an authorised device. Mark unsupported local adapters unavailable and keep credentials on the device. |
| `actions[]` | Stable action key, tool or proposal handler, effect tier, permitted identities and approval channels, requirement references, source and audience rules, receipt type. One generic tool may perform different actions. Code classifies the arguments, target and effect. Unknown actions, unsupported versions and missing handlers cannot execute. |
| `requirements[]` | A stable key, Chinese and English labels, a one-line reason, required provider events and permission levels, applicable conditions, evidence source and fix-link resolver. Actions reference these keys. Chat guidance and the console consume the same comparison. |
| `events[], subscriptions[], changeProbe?` | Events declare verification, deduplication, resource and revision, and explicit request versus passive signal. Subscriptions declare selectable events, setter, place, revocation and rechecks. An optional change probe references a read tool, validator and fingerprint handler. |
| `disclosure, audit` | Source evidence, allowed audiences and delivery-time checks. Declare redacted object references, execution identity, approval provenance and outcome vocabulary. Logs cannot stand in for provider receipts. Skills explain actions and cannot relax their constraints. |

This example shows one declaration. The handler name refers to an adapter registration. Submitting a personal vote needs no GitHub event subscription. Receiving someone else’s review does. Installation readiness does not establish the voter’s eligibility.

```yaml
schemaVersion: 1
connector: github
actions:
  - key: review.approve
    tier: proposeHighWrite
    handler: personalReview
    identities: [personalOAuth]
    approval: { subject: frozenOperation, via: [callerCard, callerReply] }
    requirements: [submitReview]
    disclosure: originalAudience
    audit: operationReceipt
requirements:
  - key: submitReview
    label: { zh: 提交评审, en: Submit review }
    reason: { zh: 向 GitHub 提交这次评审, en: Send this review to GitHub }
    events: []
    permissions: { pull_requests: write }
```

**Identity and linking.** Within tenant and agent isolation, resolve available identity kinds and grants by `(connector, entryIdentity)`. Store grant kind, provider account or installation, resource bounds and generation separately. Installation authority still requires verified installation and resource coverage. Linking a person does not convey installation-wide powers. Select an identity only when the entry is verified, eligible for this turn and usable at the execution location. A place addresses a reply. A person relates verified entries. Neither is a credential lookup key. Audit records freeze both the then-current `personId` (nullable when unlinked) and `entryIdentity`. Linking or unlinking cannot rewrite the entry, account, grant generation or place frozen for a §27 proposal, timer or watch setter. Recheck at execution. If authority lapses, pause and let the person reauthorise or submit a fresh request at an eligible entry. Never backfill old evidence from today's links. [Person and verified entry identities · RFC #320](https://github.com/gxcsoccer/always-on-agents/issues/320)

| Actual effect | Enforced minimum | Example |
| --- | --- | --- |
| `read` | Verify reader, resource, source and audience. Request missing credentials privately and check disclosure before delivery. | Reading a private review title gives no automatic right to disclose it in a group or through another entry. |
| `lowWrite` | Require a verified request and an eligible identity, recheck permission before sending and deduplicate by call. A scheduled write is limited to an existing narrow action explicitly delegated by its setter. | Post a comment. Submitting the same review text as a vote upgrades the action to high impact. |
| `proposeHighWrite` | The tool creates a frozen proposal. Explicit human approval must cover the object, revision, arguments and permitted execution route. Recheck, atomically claim and send at most once. After an uncertain response, reconcile with reads. | A merge can use the requester's own grant, or a bounded installation after a current writer approves in the target GitHub discussion. Approving a review or requesting changes requires the requester's own confirmation and authorship. |

Subscriptions (`subscribe`) and internal app maintenance keep their distinct binding, permission and lifecycle rules. Other policies can deny, ask for clarification or add confirmation. §27 retains its dedicated execution paths. A webhook delivery, a login or administrative visibility cannot substitute for approval. [GitHub operation and approval rules §27](github-integration.zh-CN.md#27-第-7-步的实现说明) · [Current effect classifier](../../src/connectors/github-policy.ts)

**Source and audience.** Read results carry resource, provenance (public, personal, bound installation or local), entry identity and eligible place. Recheck the recipient on replies, forwarding, retry, scheduled delivery and navigation from an audit reference. If the audience for private material cannot be established, disclose only safe status and continue in the person's eligible entry when needed. Linking identities never widens disclosure automatically. Keep source message bodies, tokens and local credentials out of manifests, probe diagnostics and audit lists.

## 3. Map GitHub first and try GitLab second

| Capability | Existing source | What the manifest adds |
| --- | --- | --- |
| Identities, tools and inbound events | [GitHub connector](../../src/connectors/github.ts), [installation](../../src/connectors/github-app.ts), [personal grant](../../src/connectors/github-grant.ts), [read identity](../../src/connectors/github-read-identity.ts) | Declare existing adapters, grant ownership and execution location. Reserve local login for an adapter that can prove device and account. |
| Requirements by action | [Capabilities](../../src/connectors/github-capabilities.ts), [guidance](../../src/connectors/github-guidance.ts) and [#223](https://github.com/gxcsoccer/always-on-agents/pull/223) | “接收评审” (receive reviews) requires `pull_request_review` and `pull_requests:read` to notify the user when a review arrives. “提交评审” (submit a review) requires `pull_requests:write` to send the review. Comments and votes share that permission but have different approval rules. Preserve conditional requirements when a repository webhook supplies the event and a private title still needs its own read. |
| Proposals, claims and outcomes | [Frozen operation](../../src/connectors/github-operation.ts), [approval handling](../../src/brain/github-operations.ts), [pre-send check](../../src/connectors/github-prewrite.ts), [execution and readback](../../src/connectors/github-approved-write.ts) | Reference the existing executor. Preserve `reached` when the desired state exists but cannot be attributed to this write. |
| Subscriptions and scheduled change detection | [Watch](../../src/connectors/github-watch.ts), [timerProbe contract](../../src/connectors/types.ts), [GitHub fingerprint](../../src/connectors/github-probe.ts), integrated in [#319](https://github.com/gxcsoccer/always-on-agents/pull/319) | The setter delegates a read probe in its original place. An unchanged fingerprint can skip the model turn. A change returns control to the task. An unavailable fingerprint uses the normal scheduling path with authority rechecked. A fingerprint grants no authority and supplies no new content. |

As a second connector, GitLab supplies stable project and merge-request references, event verification and deduplication, identity adapters, permissions and translated reasons for each action, source and audience checks, and attributable write receipts. Start with subscribing to merge-request reviews to exercise the same console template. GitLab's adapter must substantiate its event semantics, approval routes and actor. Omit unsupported voting identities or probes. A second provider should require no new approval page, scheduler or write state machine.

## 4. One framed console page

Use the same frame for each connector. Identity kinds drive **Authorisations**, requirements drive **Readiness**, subscriptions and derived work feed **Running**, and receipt fields drive **Write history**. **Bindings** relate places to resources. People start setup and authorisation in chat, following the provider's confirmation when required. The console shows evidence and offers revocation or stop controls. An actionable gap can link to the proper repair destination. Design owns the prototype. Web-workbench owns the page and proposed APIs below.

All proposed paths are relative to `/v1/agents/{agent}/connectors/{connector}`. Lists accept a cursor. Every row returns an opaque object reference, `eventId`, `traceId`, observation time and allowed controls. An unavailable historical reference is null with a reason. The server derives tenant, membership and visible places from the signed-in viewer, filters before counts and pagination, and authorises every detail view and mutation. Keep administrative keys out of the browser.

| View and proposed API | Fields and controls | Existing evidence / new work |
| --- | --- | --- |
| Readiness · `GET /readiness` | Per installation and action: required, granted, status, reason, observed time and a viewer-eligible fixLink. Distinguish ready, operator (app declaration), installation_owner (approval pending), syncing and unknown. Show the responsible role if the viewer cannot act. | Installation listing, capability comparisons and targeted guidance exist. Add member-readable snapshots, action aggregation and audience-bound links. |
| Authorisations · `GET /authorizations`, `DELETE /authorizations/{id}` | Person, entry identity, provider account, identity kind, linkedAt, lastUsedAt and revocability. Members list and revoke only their own grants. Agent admins can inspect agent-scoped status and cannot borrow another person's credential. An offline device retains its last verification time. | The GitHub admin endpoint already checks or revokes one grant by entry. Add viewer-filtered listing, timestamp evidence and a local adapter. |
| Bindings · `GET /bindings`, `DELETE /bindings/{id}` | Place ↔ resource, creator, creation time, version and unlink availability. The creator or a holder of binding-management authority may unlink. Delivery revalidates the binding. | The Registry already keeps versioned place/repository relations and an unlink flow. Add a cross-connector read model and version-conditional removal. |
| Running · `GET /running`, `POST /running/{id}/pause`, `POST /running/{id}/stop` | watch, timer, approval and waiting-on-auth share a kind, place, execution authority, state and next fire or waiting-since time. Advertise only applicable controls. A watch/timer may support pause or stop. An authorised viewer may stop an unclaimed approval/auth wait. | The [Registry](../../src/registry.ts) and [Brain](../../src/brain/schema.ts) already persist subscriptions, timers, proposals and waiting work separately. Add a common projection, viewer checks and accurate per-kind controls. |
| Write history · `GET /writes` | Object, action, requester and execution identity, `personId`, `entryIdentity`, `requestEventRef`, approver and method (card, caller reply or GitHub discussion, or approval not required), outcome and time. Store a reference to the request and recheck access at its origin. Outcomes are done, reached (state reached but not attributable), refused and unknown. | Existing executors keep per-operation evidence and receipts. Add a query index covering low-impact writes, approval-method provenance and visibility checks on references. Label missing historical evidence unknown. |

Agent admins can adjust quotas in agent settings. Groups gain no new admin role. Counts and deep links follow the same disclosure rules as list rows. Members see only their own authorisations and other objects they may view. Revoke, unlink, pause and stop recheck authority and version server-side and support repeat submissions. Revoking one grant invalidates only that authority. Already dispatched writes retain their receipts and work awaiting dispatch rechecks eligibility. Stop remains available when the budget is exhausted. [Existing routes](../../src/index.ts) · [Connector admin handlers](../../src/connectors/github.ts)

## 5. Delivery and acceptance

1. **Readiness, authorisations and bindings first.** Request a watch in chat and verify that the page identifies the same missing event and permission. After the installation owner grants them, the watch resumes. Distinguish a missing grant, unavailable provider evidence and changes still propagating. Reject cross-account grant listing and revocation by members.
2. **Running second.** Distinguish the next trigger from a wait for a person. Link and unlink two entries and verify that outstanding proposals, timers and watches retain their frozen entry. Revocation must never fall back to a linked account. Repeating a stop must not create a second external effect.
3. **Write history third, then a second connector.** Compare a comment, an approved write and a lost receipt. Competing approval channels yield one claim. If only the desired state is known, display “reached but not attributable”. Audit must not reveal the source text to a viewer who cannot open the original event. Exercise the same page and access contract with a read-only GitLab subscription.

## 6. Owner decisions

| Decision | Recommended default |
| --- | --- |
| Reuse a grant across linked identities? | **No.** Keep it with the entry that granted it. Frozen work keeps its original identity. Authorise separately at another entry when needed. |
| How are extensions installed initially? | Ship reviewed manifests and handlers with the code. Try GitLab read-only before deciding on an independent registry. |
| Who can change quotas and approve writes? | Agent admins manage quotas. Each high-impact write retains its action-specific actor and approval channels. The console provides inspection and revocation. |
