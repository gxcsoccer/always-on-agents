# RFC · Returning delegated work to the requester

**Decided 2026-12-04.** Phase 1 covers Feishu PR review batches. The Brain selects up to three complete passages from verified GitHub reviews. It uses one result-only model call without tools or history. The sender fills in the commit, count and review URL. An explicit verbatim request bypasses the model. Long reports link to the protected review. Tables use labelled fields in plain Feishu text. The other adapters are pending.

[Full design and decisions in Chinese](handoff-result-reply.zh-CN.md)

A person who requests a PR review in Feishu currently receives the reviewed commit and the number of inline comments. They still need to find the PR to learn what matters. We propose a short summary of the most important findings and a link to the verified review when the destination may receive that content.

A direct reply such as “review this” can name a PR through a link in a delivered answer or watch update, including a restricted one. The Brain matches the delivery receipt to the same chat and topic, then verifies that the message still exists and is unedited. Only identifiers from a restricted reply reach target selection. The requester still needs access and must request the review.

## A single result turn

The main assistant owns the reply to the original request. Each worker supplies a versioned reference to its report. The host separately supplies evidence of what actually happened, including status, commit, counts, coverage and any verified links. The result turn receives only facts and excerpts safe for its original destination. Additional sections are read on demand under the same authority and a total context budget. Reports are untrusted material. They cannot grant access, trigger a second action or set a preference.

The assistant chooses the presentation from the explicit request, then an applicable saved preference, then the default for the work. Existing conversational instruction updates handle lasting preferences within their scope. For verbatim requests the renderer copies authorized source ranges or delivers a protected complete artifact. Truncated material is labeled as an excerpt. For summaries or a requested table, the assistant selects and organizes supported findings. The system renders delivery facts and links from verified records. Silence, failure or an invalid draft falls back to the permitted factual receipt.

When the request already unambiguously calls for an exact copy, or only status can be disclosed, the same result slot can be filled without a model call. References are bound to the task, source version and audience, and expire or become unreadable when their source does. Published comments do not authorize access to private inputs or draft findings.

Keep the existing start acknowledgement and one durable final reply per request and destination. Retries, a late model response and the fallback compete for that same outbox entry. Recheck disclosure at input construction, on each artifact read and immediately before delivery. Reconcile an unknown send before retrying.

## Why build on the existing paths

Generic tasks already wake the Brain with a worker event. Guarded reports stay behind the task status tools. PR reviews deliberately remove raw findings from that path. Their batch combines outcomes and checks visibility again before sending. Mixed batches check each PR separately. A hidden item keeps the existing neutral outcome where delivery is still appropriate. [Task events](../../src/brain/tasks.ts) · [Batch receipts](../../src/brain/pr-review.ts) · [Delivery](../../src/brain/outbox.ts)

### What can be returned to the original conversation?

Every worker result in Feishu follows the same output disclosure rule as a cloud sandbox task. Check the specific source and original audience before model input, on each read and again at delivery. A group may receive private repository content only while it is internal to the organization, the requester is still a member, and either the requester’s valid grant or that group’s active binding can read the source. An unbound internal group can therefore receive a result through the requesting member’s grant. If any condition fails or cannot be verified, the group receives only the fixed “已处理” (“Handled”), without titles, repository names, links or counts. Public sources and replies to the requester’s own private chat use the existing audience checks as well. [Output disclosure §4.5](github-integration.zh-CN.md#45-输出披露所有受众) · [Internal group decision #170](https://github.com/gxcsoccer/always-on-agents/issues/170)

Publication is a separate fact. Read the review body or inline comment back from the target PR before describing a finding as published. An unposted draft, restricted source or private attachment has its own audience. Withhold it before model input whenever disclosure to the original conversation cannot be verified, even if the review itself is visible. [Publication verification](../../src/connectors/github-pr-review.ts) · [Restricted-source tracking](../../src/workers/sandbox/task.ts)

OpenAI's manager-as-tool pattern and output extraction separate conversation ownership from the payload returned. LangGraph supervisor exposes a history choice and direct forwarding. Anthropic's research system passes artifact references to preserve fidelity, while Claude Code isolates exploration and returns a compact result. These choices inform context management; our own disclosure rules determine what the requester may see. [OpenAI orchestration](https://openai.github.io/openai-agents-python/multi_agent/) · [Output extraction](https://openai.github.io/openai-agents-python/tools/#custom-output-extraction) · [LangGraph supervisor](https://github.com/langchain-ai/langgraph-supervisor-py) · [Anthropic research system](https://www.anthropic.com/research/multi-agent-research-system) · [Claude Code subagents](https://code.claude.com/docs/en/sub-agents)

## Rollout and acceptance

Start with PR review batches. Then adapt generic sandbox completion, CI diagnosis and recovery, and Doubao's existing reply-resumption flow. At each stage test the actual model input and delivered message, exact quotations, revoked access, incorrect or missing facts, partial results and duplicate delivery. Keep approval prompts independent. Rollback uses the existing outbox entry and factual fallback.

Run the same private source and original group through both a review and a sandbox task. Compare actual model inputs and delivered messages. Cover a current member in an internal group using either the group’s binding or their own valid grant without a binding. Repeat with an external group, a departed requester, revoked source access and an unverifiable check. In each case the group gets only “已处理”. Include an attachment with a narrower audience than the review and check that its text stays out of the summary.

## Decisions

1. **One disclosure rule for all workers.** Apply §4.5 and #170 to the source and original audience. An internal group may receive private repository content while the requester remains a member and their grant or that group’s binding can read the source. Otherwise send only “已处理”.
2. **Prefer the protected original for long verbatim replies.** Label a partial copy as an excerpt. When a channel cannot carry the original, give the permitted status and a protected route to it.
3. **Update the existing message while authorization is pending.** Edit the original card where supported. Elsewhere keep the initial acknowledgement and send one final result on success, refusal or expiry. Send any necessary approval prompt separately.
4. **Judge the pilot by what the reader can do with one reply.** The primary measure for expansion is whether the reader can identify the main finding and open the correct review. Also track duplicate delivery, disclosure errors, summary fidelity, latency and context usage.
