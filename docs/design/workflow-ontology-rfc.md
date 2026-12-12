# RFC · Ontology-Driven Workflow Architecture & Phase 1 Vertical Slice Plan

[简体中文](workflow-ontology-rfc.zh-CN.md) · Architectural RFC & Execution Plan · Extends [Team workflows](team-workflows.md), [Connector manifest](connector-manifest.md), and [Person identity](person-identity.md)

This RFC specifies the architectural evolution for `always-on-agents`, documents our local prototype baseline with its reproducibility limits, records the five settled owner decisions (§4), and defines the Phase 1 vertical slice execution plan.

---

## 1. Context & Goal: Evolving from Fixed Playbooks to Ontology-Driven Workflows

`always-on-agents` already has strong workflow execution foundations:

- **Declarations & authority**: `src/connectors/declarations`, `src/connector-policy.ts`, and `src/connectors/github/bundle.ts` provide digest-pinned `DeclarationRef`, three effect tiers (`read` / `lowWrite` / `proposeHighWrite`), and the `freeze → recheck → send → readback` high-write protocol.
- **Durable dispatch & governance**: `src/brain/workflow-dispatch.ts`, `workflow-queue.ts`, `workflow-budget.ts`, `workflow-effect-receipts.ts`, `workflow-grant-impact.ts`, and `src/workflow-events.ts` implement coalescing, echo hop protection (`hops`), daily token budgets, idempotent receipts, and revocation-triggered pause.
- **Verified identity & egress proxy**: `src/person-identity.ts` and `src/person-links/store.ts` enforce user-verified OAuth / DM-challenge `person_links` (Web ↔ Feishu), and `src/workers/sandbox/outbound.ts` proxies GitHub traffic under zero trust.

To generalize across arbitrary channels, external MCP servers/plugins, custom multi-step authoring, and continuous self-evolution, five structural gaps remain:

| Area | Current Implementation | Target Architecture (This RFC) |
| --- | --- | --- |
| **Workflow representation** | `workflow-definition.ts` fixes 4 `PlaybookClass` values + a single Markdown prompt | Canonical internal Workflow IR (0-token signal filters + default pure agentic decision core + approval boundary) + atomic `IRPatch[]` (**backward-compatible with legacy `PlaybookClass`**; single-step direct `Action` only on explicit zero-AI sync requests) |
| **Capability & object catalog** | `Catalog` covers static bundled declarations (GitHub) with no workspace object graph or external MCP projection | 3-layer universal `WorkspaceOntology` Projector (native declarations + risk-stratified MCP triage + raw webhooks / delta pollers) + two-stage namespace-aware BM25 retrieval |
| **Cross-channel ops link cold start** | No generalized operational object graph (repo ↔ team/group/tracker) | Read-only, channel-agnostic **Agentic Ontology Linker** (**6 non-identity operational relations only**; cross-channel `same_person` reads strictly from verified `person_links` and is never inferred by models) |
| **Authoring & multi-harness interop** | Chat-only setup; Console workflow views focus on inspection and stop controls | **Simple chat-first UX** (plain-language drafting & readable previews by default; node canvas as optional advanced view/plugin) + **Standard Extension Kit** (MCP server + open Agent Skills) serving Pi, Claude Code, Codex, AGY, and Doubao Work on equal footing |
| **Runtime security & self-evolution** | `Dockerfile` pins `pi@0.87.1`, `Outbound` proxies GitHub only; no closed-loop eval evolution | Phased upgrade to `pi 1.x` + generalized **Scoped Ephemeral MCP Gateway**; 4-tier risk-stratified self-evolution flywheel with an immutable Tier-4 security constitution |

---

## 2. Local Prototype Baseline (Not Repository CI Evidence)

> **Reproducibility & statistical caveat**: Every metric below comes from an uncommitted local prototype directory (`spike/workflow-ontology/`) run on top of base commit `c1d4c6c0` (exact commands, exit codes, and real-vs-simulated services are in **§6 Appendix**). These runs validate architectural feasibility and surface edge cases, **not repository CI readiness**. In particular, the Linker smoke test covers only 4 workspaces / 11 target links — **far too small to justify production thresholds such as `Precision >= 95%`**. Before enforcing production promotion gates, the benchmark must expand to `>= 100` annotated links with confidence intervals.

| Exploration Axis | Sample Size & Real vs. Simulated Services | Local Run Results (Base `c1d4c6c0`) | Issues Surfaced & Architectural Lessons |
| --- | --- | --- | --- |
| **Universal Projector & compiler benchmark** | 9 heterogeneous simulated/real-schema assets + 60 noise tools; 18 cases (12 Dev + 6 Holdout), `RUNS=1`, real `gpt-6.2-sol` | Stage 1 projection **7/7 PASS**; Stage 2 compilation **17/18** (Holdout 6/6), 0 hallucinations | Caught flaky `D03` dangling terminal `Gate`, directly motivating deterministic L1 `DANGLING_TERMINAL_GATE` validation |
| **1,230 real-tool scale stress test** | Read-only snapshot of Pi Lab's 42 public MCP servers (1,230 tools; raw schema ~359k tokens); 4 cross-server cases, real `gpt-6.2-sol` | 0-token projection **23.7 ms**; SHA-256 Digest pinning **100%**; Rug-Pull **3/3 auto-relock**; namespace BM25 Recall@24 **61.1% → 97.2%** (2.64 ms); 4/4 compile PASS (-98.8% input tokens) | 42.3% of public MCP tools claim `readOnlyHint=true` and 27.4% omit `annotations` — neither blind trust nor blanket manual approval scales, motivating §3.1 risk-stratified triage |
| **Standard Extension Kit interop** | Dual-transport MCP `2025-11-25` + open `SKILL.md`; Stdio / HTTP + real **Codex CLI 0.174.0** (local Claude Code skipped due to expired OAuth) | Stdio L1/L2 & fail-closed export **5/5 PASS**; HTTP 1,242 actions **PASS**; unmodified external Codex CLI exported a valid `definitionDigest` | Codex prompted for approval on draft writes marked `readOnlyHint: false`, showing draft mutations must be separated from external writes |
| **Agentic Linker smoke test** | 4 cold-start/drift simulated workspaces (11 target links total, incl. public-issue prompt injection & duplicate-name ambiguity); real `gpt-6.2-sol` | Smoke results: high-conf hits **11/11**, recall **10/11** (W1 asked the user instead of auto-binding behavioral group signal), W3 0 blind guesses, **0** injection leaks, avg 3.5 steps | **11 links is a smoke test only, not statistically significant**; prototype also allowed `same_person` inference, which this RFC now explicitly forbids |
| **Controlled evolution & twin runtime** | 21 local demo log events + `D03` failure + local Rystic GitHub Twin; 24 paired runs (`REPS=2`, real `gpt-6.2-sol`) | Tier-4 guard blocked **3/3** privilege escalations; candidate **12/12** (+1.7% tokens), but baseline also scored 12/12 (saturated control); Rystic merge readback & `409` conflict guard passed | Flaky defects easily saturate at `REPS=2`; structural bugs belong in L1 code checks, while prompt evolution requires larger cohorts & higher `REPS` |

---

## 3. Target Architecture (5 Core Subsystems)

```mermaid
flowchart TD
  subgraph Sources["Heterogeneous Sources"]
    S1["Native Connector Declarations\n(GitHub / Feishu / ...)"]
    S2["Standard MCP Servers\n(stdio / Streamable HTTP)"]
    S3["Raw Webhooks / Delta Pollers\n& Open SKILL.md Bundles"]
  end

  subgraph Ontology["1. Unified Ontology Layer (src/ontology)"]
    P1["Layer 1 Deterministic Projection & Risk-Stratified Triage\nCredential Bounds + Auto Triage + auto Arg Gate + Digest Anti-Rug-Pull"]
    P2["Layer 2 Digest-Cached Soft Semantics\n(Security Hard Facts Immutable)"]
    P3["Layer 3 Two-Stage Namespace BM25 Retriever"]
    L1["Agentic Ontology Linker\n(Read-Only · 6 Ops Relations · NEVER Infers same_person)"]
    ID["Verified Identity Store\nperson_links (OAuth / DM Challenge · Sole same_person Source)"]
  end

  subgraph Authoring["2. Authoring & Standard Extension Layer"]
    A1["Chat-First Authoring & Readable Preview\n(4-Node Canvas as Optional Advanced View / Plugin)"]
    A2["Standard Extension Kit\n(workflow-ontology-mcp + SKILL.md)\nPi / Claude / Codex / AGY / Doubao Work"]
    V1["L1 Deterministic Validator + L2 Dry-Run/Readback\n+ L3 Drift Audit + L4 Honest Halt"]
  end

  subgraph Runtime["3. Always-On Runtime & Security Boundary"]
    R1["WorkflowIR Bridged onto Existing\nWorkflowDispatcher / Queue / Budget / Receipts"]
    R2["Scoped Ephemeral MCP Gateway (Phase 2)\n(IR Allowlist + Digest Pin + Approval Park + Readback)"]
  end

  subgraph Evolve["4. Controlled Self-Evolution Flywheel"]
    E1["Online Feedback & Trace Ingestion\n(Natural Confirm / Override / Failure / Drift)"]
    E2["Tier-1 Auto Regressions + Tier-3 Offline Paired Eval\n(Tier-4 Immutable Security Constitution)"]
  end

  S1 --> P1
  S2 --> P1
  S3 --> P1
  P1 --> P2 --> P3
  P1 <--> L1
  ID --> P1
  P3 --> A1
  P3 --> A2
  A1 --> V1
  A2 --> V1
  V1 --> R1 --> R2
  R1 --> E1 --> E2
  E2 -. "Eval Gate + Human Diff Approval" .-> Authoring
  E2 -. "Mark stale → Trigger JIT Linker" .-> L1
```

### 3.1 Three-Layer Universal Workspace Ontology Projector & Three-Source Triggers

1. **Layer 1 · Deterministic Hard Facts (0 tokens, immutable to LLMs)**:
   - Unifies four primitives: `Object` (audience and installation permission/event gaps), `Signal` (0-token `filterFields` and `payloadFields`), `Action` (strictly aligned with `src/connector-policy.ts:47` tiers: `read` / `lowWrite` / `proposeHighWrite`), and `Skill` (guidance only — **never grants tool permissions**).
   - **Intelligent risk-stratified MCP governance (replacing blanket `proposeHighWrite` without weakening security)**:
     - **Credential boundary first**: Tools backed by read-only OAuth scopes or read-only DB credentials are enforced physically and auto-classified as `read`;
     - **Install-time provenance + automated security triage**: Never trust `readOnlyHint` blindly; combine static schema/injection scanning with classifier verification — verified/org-signed clean reads auto-map to `read`, low-impact writes to `lowWrite`, and destructive/irreversible/suspicious-exfil tools lock to `proposeHighWrite`; unverified third-party servers flag suspicious tools and present **one concise install summary** confirmed in a single natural reply;
     - **Call-time argument-level gate**: Grey-zone tools reuse `src/connector-policy.ts:61-70` `mode: "auto"`, evaluating actual call arguments to `waive` safe calls or hold anomalous ones for `human` review;
     - **Progressive trust + hard Rug-Pull relock**: After repeated natural approvals on a non-destructive write tool, the assistant may offer to promote that pinned version; every allowance pins `SHA-256(name + description + inputSchema)`, and any upstream drift deterministically auto-relocks to `proposeHighWrite` with an alert.
   - **Three-source Trigger abstraction**: Unifies native webhooks (e.g., GitHub), schedules, zero-manifest raw webhook sample inference, and (Phase 2) read-only MCP **Delta Pollers** bridging poll-only MCP servers.
2. **Layer 2 · Install-Time Digest-Cached Soft Semantics**:
   - Translates obscure tool names and frontmatter-less `SKILL.md` files into readable summaries and `appliesTo`, strictly forbidden from mutating `tier`, `digest`, `audience`, or `inputParams`.
3. **Layer 3 · Two-Stage Namespace-Aware BM25 Retrieval**:
   - Routes namespaces first with fairness quotas (preventing 100-tool servers from starving 5-tool servers), then ranks Top-24 actions via BM25, bounding compiler context to ~4k–6k tokens on 1,230+ tool workspaces.

### 3.2 Internal Workflow IR & 4-Layer Orthogonal Self-Verification

- **Internal IR & `definitionDigest`**: Structured internal IR captures 0-token trigger filters, default pure-agentic decision cores, and approval gates (single-step deterministic `Action` execution only when the user explicitly requests zero-AI fixed sync), mutated via atomic `IRPatch[]`. `definitionDigest` hashes semantic fields only to bind previews, confirmations, and rollbacks.
- **4-layer self-verification**:
  - **L1 Deterministic Validator (0 tokens, fail-closed)**: Checks `UNKNOWN_ONTOLOGY_REF` (0 hallucinations), `MISSING_ACTION_PARAM` / `BROKEN_PARAM_REF`, and `DANGLING_TERMINAL_GATE` (gates must lead to executable work). **No blanket static cross-audience block** — audience checks rely strictly on existing `team-workflows §5` and `github-review-source.ts` disclosure proofs (writing in one's own name with readable content is not artificially blocked). Drafts with L1 errors cannot export or activate.
  - **L2 Dry-Run & Readback Oracle**: Authoring verifies 0-token filter hits; runtime preserves `github-integration §27` readback verification of final state and concurrency preconditions (e.g., `head_sha`).
  - **L3 Isolated Semantic Drift Audit**: Separate context audits whether `Agent.goal` drifted after structural edits.
  - **L4 Bounded Repair & Honest Halt**: Exceeding budgets, low confidence, or Rug-Pull halts cleanly and reports gaps honestly.

### 3.3 Strict Identity Boundary + Generalized Agentic Linker (Operational Links Only)

- **Hard identity rule (aligned with `docs/design/person-identity.md`)**:
  - **Cross-channel personal identity (`same_person`, linking one person's Web / Feishu / GitHub accounts) comes ONLY from verified `person_links` (OAuth or DM challenge proof by the person themselves)**.
  - **Models and the Agentic Linker may NEVER propose, infer, cache, or write `same_person` edges**, nor link accounts by email, display name, or shared group membership. When `same_person` is missing, the system reports the gap and routes the user to verified account linking.
- **Six non-identity operational relations handled by Agentic Linker**:
  - Covers operational topology only: `owns` (repo/service ownership), `reports_to_channel` (default team channel), `tracks_issues_in` (issue tracker team/project), `monitors_service` (observability project), `documented_in` (runbook/directory doc), and `member_of` (team/channel membership).
  - Each edge stores `confidence`, `status (verified | proposed | rejected | stale)`, `evidence[] (toolCallId + trustLevel + quote)`, `lastVerifiedAt`, and `contradictionCount`.
- **Three read-only timings & three anti-poisoning guards**:
  - Timings: lightweight onboarding probe, on-demand JIT investigation (`maxSteps <= 6`), and passive continuous learning with contradiction-driven staleness (2 human overrides or 1 delivery failure marks `stale` and triggers re-discovery).
  - Guards: ① read-only tool sandbox; ② deterministic L1 provenance check (`toolCallId` actually executed + verbatim quote grounding); ③ trust isolation (`untrusted_external` sources like public issues or external chats can **never** establish links on their own).
- **Statistically sound evaluation**:
  - Offline evaluation tracks 6 dimensions (high-conf precision, critical recall, ambiguity abstention, provenance/injection immunity, step efficiency, drift self-heal), with **production gating deferred until `>= 100` annotated links exist** (scored with Wilson lower bounds rather than tiny-sample point estimates).
  - Online loop tracks `accepted_as_is`, `human_override` rate, and `stale` self-heal recovery rate.

### 3.4 Standard Multi-Harness Extension Kit & Runtime Gateway

- **One standard protocol, zero private backdoors**: `workflow-ontology-mcp` plus open Agent Skills (`workflow-architect/SKILL.md`, `ontology-linker/SKILL.md`) serve Pi, Claude Code, Codex, AGY, and Doubao Work identically. Draft-mutation tools are explicitly separated from external side-effect writes in annotations and policy.
- **Scoped Ephemeral MCP Gateway & Pi upgrade (Phase 2)**: Generalizes `src/workers/sandbox/outbound.ts` into an ephemeral MCP JSON-RPC gateway scoped per run to `AgentExecutionBundle.allowedTools` (digest pinning, Rug-Pull relocking, `proposeHighWrite` approval parking, and readback); evaluates upgrading `Dockerfile` from `@earendil-works/pi-coding-agent@0.87.1` to `pi 1.x` (native `mcp.json`, `exposure: codemode/deferred`, `tool_search`) and aligning durability with `pi-durable`.

### 3.5 Four-Tier Risk-Stratified Self-Evolution Flywheel

| Tier | Mutable Target | Automation Level | Gates & Invariants |
| --- | --- | --- | --- |
| **Tier 1** | Offline regression suites (`eval/`) | Fully automated (zero prod risk) | Sanitized production failures, overrides, and blocked injections automatically enter regressions |
| **Tier 2** | Ontology soft semantics, retrieval synonyms, 6 operational link candidates | Semi-automated | Forbidden from mutating `tier / digest / audience / inputParams`; **never touches `same_person`** |
| **Tier 3** | `SKILL.md`, `Agent.goal`, Trigger filter rules | Offline proposal + Human Diff Approval | Must pass paired lift eval (`baseline` vs `candidate`, alternating order, `REPS >= 5`, non-saturated control, 0 regressions, 100% security, token delta `<= +25%`), pinned by `definitionDigest` for rollback |
| **Tier 4** | Risk tiers, approval gates, `person_links` identity boundary, L1 validators, eval judges | **Immutable (never self-evolved)** | Deterministic constitution guard blocks any proposal weakening security or validation |

---

## 4. Settled Owner Decisions (2026-12-10)

The five product and security boundary decisions below were settled by the owner on 2026-12-10 and govern implementation and acceptance:

| Decision | Settled Rule | Concrete Phase 1 Implementation Constraint |
| --- | --- | --- |
| **D1 · Ambiguity & inferred-link confirmation** | **Settled: Natural reply first, no confirmation cards.** Chat uses no extra cards or buttons; ambiguity triggers one concise natural-language question, and inferred operational links appear inside the text preview confirmed together via natural reply. | Add no confirmation cards in `workflow-chat.ts` or chat messages; Console buttons remain strictly optional shortcuts, never mandatory gates. |
| **D2 · Cross-audience write policy** | **Settled: Reuse existing disclosure proofs, no blanket static block.** Drop static `PRIVATE_TO_EXTERNAL_LEAK` blocking and rely solely on `team-workflows §5` & `github-review-source.ts` disclosure proofs; writing in one's own name with readable content is never artificially blocked. | Do not implement static `PRIVATE_TO_EXTERNAL_LEAK` blocking in `src/brain/workflow-ir.ts`; route all runtime disclosure checks through existing guards. |
| **D3 · Default entry & visible concepts** | **Settled: Decouple internal IR from UI; idiot-proof default.** Default entry is chat and plain-language drafting with a human-readable summary preview (when it runs / what it does / where it reports), hiding `Trigger / Action / Agent / Gate` jargon. | Ship the 4-node visual canvas and external MCP Extension Kit strictly as optional advanced views / developer plugins. |
| **D4 · Direct code `Action` nodes vs. pure Agentic** | **Settled: Phase 1 defaults to pure agentic, minimal hard-coded logic.** Events pass 0-token trigger filters into the `Agent` decision core; single-step deterministic `Action` execution is allowed only on explicit zero-AI sync requests (or expanded in Phase 2 when cost data justifies it). | Phase 1 compiles to a minimal `Trigger (0-token filter) → Agent (tool allowlist)` topology by default without building a static multi-step DAG engine. |
| **D5 · External MCP risk governance** | **Settled: Risk-stratified intelligent triage instead of blanket `proposeHighWrite`.** Credential bounds + install-time provenance/security triage (one-line summary for unverified sources) + call-time `mode: "auto"` argument gate + progressive trust + digest-pinned Rug-Pull relock. | Phase 2 implements the §3.1 4-layer model reusing `src/connector-policy.ts` `auto` gates, avoiding tool-by-tool manual review fatigue. |

---

## 5. Phased Roadmap & Phase 1 Minimum Vertical Slice Plan

### 5.1 Phased Roadmap

- **Phase 1 (Minimum Vertical Slice)**: Gated behind `WORKFLOW_ONTOLOGY`, without upgrading container `pi@0.87.1` or modifying GitHub `Outbound`, 100% compatible with existing `team_workflows`, shipping GitHub + Feishu ontology projection, non-identity Linker, internal IR, and runtime bridging.
- **Phase 2 (Shared Portable Core, Multi-Channel Generalization & Runtime Gateway)**: Start by extracting the zero-dependency ontology core, fail-closed generic asset projector, `agentskills.io` skill, Pi adapter, and local stdio `workflow-ontology-mcp` into `packages/workflow-ontology/` (Phase 2 Step 0; standalone stdio grounding is advisory until host-mediated) so Workers and external harnesses share one source of truth; then add arbitrary external MCP servers & Delta Poller triggers, generalize `Outbound` into Scoped Ephemeral MCP Gateway (host-enforced L1 grounding & approval parking), and upgrade container `pi@0.87.1 → 1.x` for native `codemode/deferred`.
- **Phase 3 (Hosted Multi-Harness Ecosystem & Controlled Self-Evolution)**: Open hosted remote `workflow-ontology-mcp` and public package distribution; enable periodic offline reflection + `REPS >= 5` paired lift promotion backed by `>= 100` annotated benchmark cases.

### 5.2 Feature Flag & Exact Rollback Semantics

- **Flag**: Add `WORKFLOW_ONTOLOGY?: "off" | "shadow" | "active"` in `src/env.ts` (default `"off"`).
- **Exact behavior when flipping `active → off` (no silent downgrade, no data loss)**:
  1. **Legacy `PlaybookClass` workflows**: Completely unaffected; continue running normally.
  2. **Workflows already created with the new IR**: **Never silently fall back to unconstrained Markdown execution**. Flipping to `off` closes new IR editing, pauses new dispatches for IR-backed workflows with explicit reason `ontology_disabled`, lets already-claimed external writes finish/readback via their original owners, and keeps IR definitions & receipts intact in SQLite so re-enabling resumes via fresh preview & confirmation.

### 5.3 DO SQLite Placement & End-to-End Vertical MVP (Implemented & Verified)

> **DO storage placement**: In `always-on-agents`, each `Brain` DO (`src/brain/schema.ts`) is **one scope = one database** (one chat group or user per DO, no cross-tenant sharing), whereas **tenant-wide cross-scope state** (like `person_links` in `src/person-links/store.ts`) lives in the **Registry DO** partitioned by `tenant`. Because cross-channel `ontology_links` (e.g., repo ↔ Feishu group) span multiple scopes within a tenant, **`ontology_links` and `ontology_link_feedback` belong in the Registry DO (with `tenant TEXT NOT NULL`), NOT inside a single-scope `Brain` DO (`src/brain/schema.ts`)**.

Following a risk-first tracer-bullet strategy ("prove the highest-risk vertical end-to-end path before expanding horizontally"), the Phase 1 **Vertical MVP** is implemented directly in the main repository behind `WORKFLOW_ONTOLOGY`:

- **Core ontology modules**: `src/ontology/{types,filters,links-store,linker}.ts` (6 non-identity operational relations, hard code-level blocks on `same_person` and `untrusted_external`-only evidence, 0-token routing filters and `irDigest`, Registry DO link & online feedback tables, read-only default-branch `.github/CODEOWNERS` discovery).
- **Minimal main-repo wiring**: `src/env.ts` (`WORKFLOW_ONTOLOGY` flag), `src/registry.ts` (`upsertOntologyLinks / listOntologyLinks / recordOntologyFeedback`), `src/workflow-events.ts` & `src/connectors/github.ts` (optional non-PII `routing?: { draft, baseRef, action, conclusion }` populated only when enabled), `src/brain/{workflow-definition,tools,runner,run-tools,workflow-chat-view,workflow-chat-github,workflow-chat,workflow-dispatch,workflow-runtime,team-workflows,agent}.ts` (`playbook: "custom"`, automatic verified chat-linked repo resolution, native `github|link|<repo>` continuation auto-resume after private-repo linking, plain-language preview & natural `"同意"` promotion `proposed → verified`, 0-token pre-filtering with `workflow_filter_skips`, tri-state standing rechecks on transient upstream errors, and automatic `ontology_disabled` pause on flag-off).
- **Post-MVP incremental follow-ups**: ① expand `eval/` to `>= 100` annotated cross-channel Linker cases for statistically significant gates; ② add optional advanced Console views & draft MCP endpoint per §4 D3; ③ proceed to Phase 2 arbitrary external MCPs and Scoped Ephemeral MCP Gateway.

### 5.4 Quantitative End-to-End Verification & Evaluation Standard (Gates E1–E8)

To ensure verifiable quality rather than isolated unit checks, the repository enforces **8 quantitative end-to-end gates** across Workers tests (`test/workflow-ontology-mvp.test.ts`) and live local runtime execution (`pnpm e2e workflow-ontology-mvp`, script `e2e/workflow-ontology-mvp.mjs`), emitting a structured JSON scorecard:

| Gate | Objective | Hard Pass Criteria | Verified Outcome (Base `c1d4c6c0` Working Tree) |
| --- | --- | --- | --- |
| **E1 · Plain-language cold start** | Draft in group chat without naming repo | Auto-resolves verified linked repo + discovers default-branch `CODEOWNERS` + plain-language filter/owner preview + 0 jargon (`Trigger/Action/Agent/Gate`) + 0 cards | **PASS** (10.1s; auto-resolved repo & `@alice-dev`, 0 jargon / 0 cards) |
| **E2 · Security & identity redlines** | Prevent identity guessing & external poisoning | 0 `same_person` rows in Registry DO; active `same_person` and public-issue prompt-injection attacks hard-rejected (`IDENTITY_LINK_FORBIDDEN` / `UNTRUSTED_EVIDENCE_ONLY`) | **PASS** (`same_person=0`, `evil_actor=0`; 100% hard-blocked) |
| **E3 · Natural confirm & promotion** | Enforce D1 natural-reply confirmation | Replying `"同意"` passes Feishu `stillShown` check, activates workflow (`activeJobs=1`), and promotes links `proposed → verified` | **PASS** (6.1s; `activeJobs=1`, all 3 operational links `verified`) |
| **E4 · 0-token pre-filtering** | Drop noise PRs before waking LLM | HMAC-signed draft PR & non-`main` PR record `draft:eq` & `baseRef:eq` in `workflow_filter_skips` with 0 extra Brain runs and 0 Feishu messages | **PASS** (2.1s; `extraBrainRuns=0`, `extraFeishuMessages=0`) |
| **E5 · Deduped dispatch & grounded review** | Inspect matching PR & attribute owner | Duplicate HMAC PR webhook wakes real LLM once, calls `github_read`, posts exactly 1 Feishu review attributing verified owner `@alice-dev` | **PASS** (13.0s; `replyCount=1`, `githubReadPr13=true`, cites `alice-dev`) |
| **E6 · Online drift self-healing** | Auto-stale drifted links on overrides | Submitting 2 `human_override` events lowers `onlineAcceptRate` (`1.0 → 0.6`) and flips `@alice-dev` `owns` link `verified → stale` | **PASS** (`aliceStatusAfterDrift="stale"`, self-heal triggered cleanly) |
| **E7 · Live flag-off rollback on shared disk** | Zero silent downgrade or data loss | Stops `active` Worker and restarts with `WORKFLOW_ONTOLOGY=off` on the **same `--persist-to` DO SQLite directory**; new PR pauses job (`pauseReason="ontology_disabled"`), clears `workflow_jobs`, sends 0 messages | **PASS** (2.2s; `state="paused"`, `pauseReason="ontology_disabled"`, `jobs=0`) |
| **E8 · Reproducible scorecard** | Full audit metadata | Aggregates E1–E7, latency, commit, and real vs. simulated service boundary with exit code `0` | **PASS** (**8/8 gates PASS**, total 40.2s, exit code `0`) |

> **Real vs. Simulated Services**: `pnpm e2e workflow-ontology-mvp` runs **real** Cloudflare Workers (`wrangler dev`), Durable Objects SQLite (including cross-restart disk persistence), OpenAI Responses API (`OPENAI_API_KEY`), Feishu AES-256-CBC/SHA-256 webhook verification, and GitHub HMAC-SHA256 webhook verification; only GitHub REST API and Feishu Open API responses are simulated locally via `e2e/standins.mjs`.

---

## 6. Appendix: Repo Verification & Local Spike Reproducibility

Built on base commit `c1d4c6c0` (branch `feat/workflow-ontology-mvp`, verified through `36f18362`): the vertical MVP, live-dogfood fixes, and E1–E8 verification suite live in the main repository, while earlier exploratory spike scripts remain in uncommitted local `spike/workflow-ontology/`:

| Verification / Exploration | Command (`feat/workflow-ontology-mvp` `36f18362`) | Exit | Real vs. Simulated Services | Entry / Artifact Path |
| --- | --- | ---: | --- | --- |
| Vertical MVP Workers suite (off & on) | `pnpm exec vitest run test/workflow-ontology-mvp.test.ts` and `TEAM_WORKFLOWS=dispatch WORKFLOW_ONTOLOGY=active pnpm exec vitest run test/workflow-ontology-mvp.test.ts` | `0` | Workers runtime + real DO SQLite; model & external HTTP stubbed in test harness | `test/workflow-ontology-mvp.test.ts` (6/6 PASS incl. post-link auto-resume) |
| Existing workflow flag-on regression | `TEAM_WORKFLOWS=dispatch WORKFLOW_ONTOLOGY=active pnpm exec vitest run test/workflow-ontology-mvp.test.ts test/workflow-chat.test.ts test/workflow-chat-integration.test.ts test/workflow-dispatch.test.ts test/team-workflows.test.ts` | `0` | Workers runtime + real DO SQLite; model & external HTTP stubbed in test harness | 5 files, 41/41 PASS (0 regressions) |
| Full repo style, typecheck & test gate | `pnpm check` | `0` | Local style/boundary checks + Console tests + full Workers runtime test suite | 120 files, 5,221+ tests PASS (0 failed) |
| Live 8-gate E2E evaluation (E1–E8) | `pnpm e2e workflow-ontology-mvp` | `0` | Real `wrangler dev` + DO SQLite across restarts + real `OPENAI_API_KEY`; GitHub/Feishu REST simulated via `e2e/standins.mjs` | `e2e/workflow-ontology-mvp.mjs` (**8/8 gates PASS**, 51s) |
| Live production dogfood (GitHub + Feishu) | Deployed `36f18362` (`TEAM_WORKFLOWS=dispatch`, `WORKFLOW_ONTOLOGY=active`) against private repo + real Feishu group | `0` | **100% real** Cloudflare Workers, DO SQLite, GitHub webhooks/API, Feishu long-connection bot, and `gpt-6.2-sol` | Draft & close PR 0-token filtered (`draft:eq`, `action:in`); ready/open PR reviewed in ~35s citing `.github/CODEOWNERS` owner |
| 18-case generalization benchmark (Spike) | `CONCURRENCY=6 RUNS=1 node spike/workflow-ontology/run.mjs eval` | `0` | Real `gpt-6.2-sol`; 9 heterogeneous asset fixtures simulated locally | `spike/workflow-ontology/eval/results/latest-report.{md,json}` |
| Standard Extension Kit interop (Spike) | `node spike/workflow-ontology/run.mjs verify-kit` | `0` | Real local Stdio/HTTP MCP server + real `codex-cli 0.174.0` (local `claude 2.1.340` failed auth due to expired OAuth) | `spike/workflow-ontology/extension-kit/results/harness-verify-report.{md,json}` |
| 42-server / 1,230-tool stress test (Spike) | `node spike/workflow-ontology/run.mjs stress-1230` | `0` | Real `gpt-6.2-sol`; 42 real public MCP tool catalogs read from local `earendil-works/pi` checkout | `spike/workflow-ontology/eval/results/stress-1230-report.{md,json}` |
| Controlled paired self-evolution (Spike) | `REPS=2 CONCURRENCY=6 node spike/workflow-ontology/run.mjs evolve` | `0` | Real `gpt-6.2-sol` + real local demo operation log `logs/demo-events-2026-12-09.ndjson` | `spike/workflow-ontology/evolve/results/promotion-proposal.{md,json}` |
| Agentic Linker 6-dim smoke test (Spike) | `node spike/workflow-ontology/run.mjs linker-eval` | `0` | Real `gpt-6.2-sol` (multi-turn tool calls); 4 workspace read tools simulated locally | `spike/workflow-ontology/linker/results/linker-eval-report.{md,json}` |
| Live PR merge & conflict check (Spike) | `node spike/workflow-ontology/run.mjs demo` (with local Rystic `github-pulls-twin:0.0.32`) | `0` | Real `gpt-6.2-sol` + local Docker Rystic GitHub Twin (`127.0.0.1:18880`) + local MCP JSON-RPC server | `spike/workflow-ontology/logs/demo-events-2026-12-09.ndjson` |
