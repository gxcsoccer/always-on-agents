# RFC · Returning delegated work to the requester

[Full design and decisions in Chinese](handoff-result-reply.zh-CN.md)

A person who requests a PR review in Feishu currently receives the reviewed commit and the number of inline comments. They still need to find the PR to learn what matters. We propose a short summary of the most important findings and a link to the verified review when the destination may receive that content. This is a design proposal.

## A single result turn

The main assistant owns the reply to the original request. Each worker supplies a versioned reference to its report. The host separately supplies evidence of what actually happened, including status, commit, counts, coverage and any verified links. The result turn receives only facts and excerpts safe for its original destination. Additional sections are read on demand under the same authority and a total context budget. Reports are untrusted material. They cannot grant access, trigger a second action or set a preference.

The assistant chooses the presentation from the explicit request, then an applicable saved preference, then the default for the work. Existing conversational instruction updates handle lasting preferences within their scope. For verbatim requests the renderer copies authorized source ranges or delivers a protected complete artifact. Truncated material is labeled as an excerpt. For summaries or a requested table, the assistant selects and organizes supported findings. The system renders delivery facts and links from verified records. Silence, failure or an invalid draft falls back to the permitted factual receipt.

When the request already unambiguously calls for an exact copy, or only status can be disclosed, the same result slot can be filled without a model call. References are bound to the task, source version and audience, and expire or become unreadable when their source does. Published comments do not authorize access to private inputs or draft findings.

Keep the existing start acknowledgement and one durable final reply per request and destination. Retries, a late model response and the fallback compete for that same outbox entry. Recheck disclosure at input construction, on each artifact read and immediately before delivery. Reconcile an unknown send before retrying.

## Why build on the existing paths

Generic tasks already wake the Brain with a worker event. Guarded reports stay behind the task status tools. PR reviews deliberately remove raw findings from that path. Their batch combines outcomes and checks visibility again before sending. Mixed batches check each PR separately. A hidden item keeps the existing neutral outcome where delivery is still appropriate. [Task events](../../src/brain/tasks.ts) · [Batch receipts](../../src/brain/pr-review.ts) · [Delivery](../../src/brain/outbox.ts)

### Who can receive a published review summary?

The adapter would use only the review body or inline comments read back from the target PR and matched to this publication. It would recheck the receipt’s visibility for the original conversation before selecting text. [Review access](../../src/connectors/github-review-access.ts) · [Publication verification](../../src/connectors/github-pr-review.ts)

| Verified visibility | Who can receive the summary |
| --- | --- |
| `public` | The original conversation can receive a summary of the published review on the public PR. |
| `linked` | The original group can receive it while its binding to that same repository is active. The binding already gives the group access to the PR and its comments. |
| `personal` | Only the requester’s own original private chat can receive it, while their repository grant is still valid. |

Unposted drafts, restricted sources, private attachments and original prompts are excluded. If published text cannot be separated from restricted material, return only permitted facts. Disclosure of private review text to other private groups remains open. A personal grant or another group’s binding cannot authorize it. [Restricted-source tracking](../../src/workers/sandbox/task.ts)

OpenAI's manager-as-tool pattern and output extraction separate conversation ownership from the payload returned. LangGraph supervisor exposes a history choice and direct forwarding. Anthropic's research system passes artifact references to preserve fidelity, while Claude Code isolates exploration and returns a compact result. These choices inform context management; our own disclosure rules determine what the requester may see. [OpenAI orchestration](https://openai.github.io/openai-agents-python/multi_agent/) · [Output extraction](https://openai.github.io/openai-agents-python/tools/#custom-output-extraction) · [LangGraph supervisor](https://github.com/langchain-ai/langgraph-supervisor-py) · [Anthropic research system](https://www.anthropic.com/research/multi-agent-research-system) · [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)

## Rollout and open decisions

Start with PR review batches. Then adapt generic sandbox completion, CI diagnosis and recovery, and Doubao's existing reply-resumption flow. At each stage test the actual model input and delivered message, exact quotations, revoked access, incorrect or missing facts, partial results and duplicate delivery. Keep approval prompts independent. Rollback uses the existing outbox entry and factual fallback.

For the review pilot, check that a public PR, its original group with an active same-repository binding, and the requester's own authorized private chat each deliver the published finding in the applicable case. A group bound to a different repository, a group whose binding was revoked, and another person's private chat must never receive the private finding.

1. Should other private groups ever receive summaries of private reviews? If so, who may authorize sharing with that group and how should delivery verify it?
2. Prefer a protected artifact for long verbatim responses, with an explicitly labeled excerpt when no complete artifact survives?
3. While publication awaits authorization, update an existing message where supported and defer the final reply elsewhere?
4. Pilot on whether readers identify the important finding and open the correct review, alongside disclosure, duplication, fidelity, latency and context usage?
