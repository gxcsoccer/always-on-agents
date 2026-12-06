# Roll out GitHub declarations and team workflows

**English** | [简体中文](connector-workflow-rollout.zh-CN.md)

Start with the existing handlers serving traffic. Change one decision at a time, first on an isolated test Worker, then on the production Worker. The rollout flags apply across the target Worker. A test group on the production Worker still shares the production flags. Complete the test acceptance below before enabling the corresponding production stage.

## Set the rollout flags

Use a clean checkout of the reviewed, already deployed commit. Record its SHA, the current Worker version, the three deployed rollout flag values and the last known-good stage. Verify that the target configuration matches the deployment, including other variables, storage and container bindings. Set `ROLLOUT_CONFIG` to the absolute path of the standalone Wrangler configuration for that target. The checked-in configuration has no named staging environment. Start with empty `CONNECTOR_DECLARATIONS` and `TEAM_WORKFLOWS` and with `RUN_OUTCOMES=off` (also the default when unset). If the target is partially rolled out, start from its verified matching row.

The shell function sets all three plain-text bindings explicitly on each deployment. It keeps other remotely set variables and skips container updates for this flags-only operation. Empty values select the defaults for the first two arguments. Supply `off` or `record` as the third. Record the new values in the target's deployment configuration so that a later ordinary deploy preserves them. [Worker configuration](../../wrangler.jsonc) · [Deployment and Durable Object handoff](../operations.md#deploying)

```sh
SHADOW='github-read-shadow,github-write-shadow,github-triggers-shadow'
READ='github-read,github-write-shadow,github-triggers-shadow'
WRITE='github-read,github-write,github-triggers-shadow'
LIVE='github-read,github-write,github-triggers'

stage() {
  pnpm exec wrangler deploy --config "${ROLLOUT_CONFIG:?}" --keep-vars \
    --containers-rollout none \
    --var "CONNECTOR_DECLARATIONS:$1" --var "TEAM_WORKFLOWS:$2" \
    --var "RUN_OUTCOMES:${3:?use off or record}"
}
```

Record the following bindings alongside the stage flags. The CI settings are JSON arrays in the target Wrangler configuration. Use a fresh epoch for each activation. [CI configuration and example entries](../ci-followup.md)

| Binding | Default | Effect |
| --- | --- | --- |
| `GITHUB_CI_FOLLOWUP` | Empty list | Selects signed CI intake by tenant, repository name, numeric repository ID and epoch. Set `mode` to `off` for explicit follow-up or `on` for automatic diagnosis. |
| `GITHUB_CI_REPAIR` | Empty list | For the separate repository CI service, a matching intake entry and epoch allow sandbox preparation at `prepare` or a PR approval request at `push`. Leave the list empty for the reporting drill. |
| `WATCH_FILTER_MODEL` | Unset | Optionally uses this model to filter repository-watch updates before the normal notification decision. |
| `INTENT_MODEL` | `BRAIN_MODEL` | Chooses the model for GitHub intent and approval interpretation. |
| `STRICT_TRANSITIONS` | Off | Set to `1` to throw on an invalid GitHub write-state transition. By default the stored state stays at its previous step. |

## When to advance or roll back

Do not enable the `GITHUB_CI_REPAIR` push stage until the Worker can independently verify the proposed changes and all push safeguards in #448 pass.

Do not enable `TEAM_WORKFLOWS=dispatch` (stages 5 and 6) until all six dispatch requirements in #449 are met, including recovery of interrupted writes and bounded retries.

The times below are recommended **minimum observation periods** for this rollout. Start the clock when the target is serving the new version. Extend it until the listed traffic has actually occurred. At every stage, apply the signal checks below. Hold promotion on an unexplained mismatch or missing evidence. For a wrong audience, unapproved effect or duplicate send, run that row's rollback immediately.

| Stage | Apply | Minimum soak and evidence to advance | Roll back one stage |
| --- | --- | --- | --- |
| 1 · Compare all three surfaces | `stage "$SHADOW" '' off` | 24 h. Exercise an allowed and a denied read, a write with an approval decision, a review watch and a scheduled tick. Existing handlers produce the expected outcomes once. All three comparisons agree. | `stage '' '' off` |
| 2 · Serve declared reads | `stage "$READ" '' off` | 24 h. Verify allowed reads return to the intended audience and loss of access prevents disclosure. Writes and triggers still agree in shadow. | `stage "$SHADOW" '' off` |
| 3a · Serve declared writes | `stage "$WRITE" '' off` | 24 h. Exercise a low-impact test write and an approval-required proposal. An ineligible reply produces zero effects. The eligible approval and a duplicate delivery yield exactly one provider effect and a matching receipt. | `stage "$READ" '' off` |
| 3b · Serve declared triggers | `stage "$LIVE" '' off` | 24 h **and** one full cycle of the watched timer. Verify a review event, its redelivery, a scheduled tick and a stop. Watch and timer keep their setter and destination. Check notification counts at the destination. | `stage "$WRITE" '' off` |
| 4 · Enable passive workflow definitions | `stage "$LIVE" shadow off` | 24 h. Verify a pinned preview and one eligible confirmation in the test environment. A stale or wrong-person confirmation activates nothing. The workflow produces zero model turns and zero sends. | `stage "$LIVE" '' off` |
| CI intake · Isolated test Worker | Add the disposable repository to `GITHUB_CI_FOLLOWUP` with a fresh epoch and `mode: "off"`. Set `GITHUB_CI_REPAIR` to `[]` in the target configuration and repeat stage 4. | Verify signed failure intake for the selected repository and record the head and check name. Keep repair disabled throughout stage 5. | Restore the previous CI bindings in the target configuration and repeat stage 4. |
| 5 · Dispatch confirmed workflows | `stage "$LIVE" dispatch off` | 48 h including a UTC day change. Verify the review and CI playbooks on the isolated test Worker before production dispatch. Check one logical turn for a duplicate review plus a CI failure in the same window, one failure report and zero repair pushes, no sends after stop, receipts and budget accounting across midnight. | `stage "$LIVE" shadow off` |
| 6 · Record runs and enable stop | `stage "$LIVE" dispatch record` | Complete one request in the test group. On a second, stoppable run, use the panel as an eligible viewer to stop it. Verify each outcome, the stop taking effect, and a 404 for a viewer without access. | `stage "$LIVE" dispatch off` |

Stage 6 enables `RUN_OUTCOMES=record` independently. Returning to `off` stops new run records and makes both the run panel and stop endpoint return 404. Workflows stay in `dispatch`. Previously accepted stops remain effective and outstanding cancellations continue. Housekeeping continues to remove up to 500 expired turns and their spans per alarm, including in workflow-only scopes. A full batch schedules a turn-only pass two minutes later, including after rollback. The 30-day cutoff uses the last decision and preserves the steps of live or still-retained turns. [Run panel and stop routes](../../src/run-panel-route.ts) · [Stop and rollback tests](../../test/turn-stop.test.ts)

Rolling back changes the handler for subsequent work. Already sent messages, repository writes and receipts persist. Reconcile a claimed write or uncertain delivery with its original owner and provider readback before any further action. Preserve the journal and the generation. [Declaration modes and rollback](../design/connector-manifest.md) · [Workflow lifecycle](../design/team-workflows.md)

## What to watch

Start `pnpm exec wrangler tail --config "${ROLLOUT_CONFIG:?}" --format json` while exercising a case. Use retained Worker logs for the whole soak. Record stage, UTC interval, commit, case counts and outcomes. Keep message bodies and private identifiers out of the rollout report.

| Signal | Interpretation and operator action |
| --- | --- |
| `connector_authority: "shadow"` or `connector_policy: "shadow"` | These are JSON fields. Authority disagreement can carry `mismatch: true` **or** unequal `live` and `shadow` values. Policy logs unequal decisions and the tier. Investigate `observer_failed` as missing comparison coverage. Reproduce the same refusal/approval before advancing. [Authority dispatch](../../src/connectors/github-dispatch.ts) · [Authority observer](../../src/connectors/github-authority-shadow.ts) · [Policy comparison](../../src/connector-policy.ts) |
| `event: "trigger_shadow_mismatch"` or `"trigger_shadow_error"` | Inspect the reported site (watch, timer, probe or budget). An exception or catalogue error also leaves parity unproved. Repeat the matching event or tick in test and check the actual effect. [Trigger comparison](../../src/connector-triggers.ts) · [GitHub trigger adapter](../../src/connectors/github-trigger-dispatch.ts) |
| `event: "invalid_connector_declarations"` | An unknown entry, an empty list element or two modes for one surface disables **all three** declaration surfaces. The parser reports once per isolate with `fallback: "native"`. Restore the previous row, correct the list and repeat the affected cases. [Flag parser](../../src/connectors/github-dispatch-modes.ts) |
| Workflow active state `paused` with `reason` | Read the current generation through the authorized workflow owner. `grant_revoked` means a required grant no longer stands. Verify the setter, resource and grant. `hop_limit` means the chain exceeded its configured downstream-hop limit. Inspect the chain and its receipts. Resume with a fresh eligible preview and confirmation. A budget-parked turn waits for capacity. `awaiting_receipt` requires delivery readback. These have separate handling. [Owner status](../../src/brain/team-workflows.ts) · [Dispatcher](../../src/brain/workflow-dispatch.ts) |

## Acceptance before production

### Configure the workbench on the isolated test Worker

Enable `GITHUB_CAPABILITY_GUIDANCE=1` in the test target’s Wrangler configuration by setting `vars.GITHUB_CAPABILITY_GUIDANCE` to the string `"1"`. In the workbench, request readiness for a connected repository the viewer can access and inspect its permission or event evidence. With guidance unset or disabled, actions for that repository report `unknown / capability_guidance_disabled`. This test setting is independent of the production rollout stages. [Readiness implementation](../../src/connectors/github-readiness.ts)

Configure `WEB_GOOGLE_CLIENT_ID` and `PUBLIC_ORIGIN`. Register that exact test origin with the Google sign-in client. Keep the `web` connector enabled by leaving it out of `CONNECTORS_OFF`. Build the console with `pnpm console:build` and use the checked-in `ASSETS` binding for `apps/console/dist` on the same Worker, so the page and APIs share `PUBLIC_ORIGIN`. [Worker configuration](../../wrangler.jsonc) · [Web workbench pilot](../operations.md#web-workbench-pilot)

Sign in as an invited test member and use the same-origin session cookie. Under `/v1/web/agents/{agent}/`, check `connectors/github/readiness?repository=owner/repo`, `connectors/github/authorizations` and `workflows`. An ordinary unlinked web member sees an empty list of grants created in Feishu. [Browser session API](../operations.md#agent-apis-in-a-browser-session)

For the stage 6 positive case, use a test member whose exact web entry is already on the test tenant’s `connector_admins` list. Read a recorded chat turn with `GET runs/{id}?scope=…`. On an open chat turn with `can.stop`, send `POST runs/{id}/stop?scope=…` with the current panel revision in `expected_revision`. Check the same protected run as an ordinary unlinked web member (404). POST and DELETE require the same-origin `Origin`, `X-AOA-Web: 1` and `Content-Type: application/json`.

Stage A of identity linking in #320 will add one more flag when it lands. [Identity linking RFC](https://github.com/gxcsoccer/always-on-agents/issues/320)

Run `pnpm console:verify-origin "$PUBLIC_ORIGIN"` after deployment to check that the site preloads and serves the licensed font used by the console.

### Rehearse with fixtures

Run `CONNECTOR_DECLARATIONS=github-read,github-write,github-triggers TEAM_WORKFLOWS=dispatch RUN_OUTCOMES=record pnpm exec vitest run test/workflow-dispatch.test.ts test/team-workflows.test.ts test/github-operations.test.ts test/declared-triggers.test.ts test/workflow-dogfood-api.test.ts test/web-workbench.test.ts test/run-outcomes.test.ts test/turn-stop.test.ts`. Workers SQLite, the turn driver and the approval owner execute locally. Signals, model responses and provider delivery are simulated. CI covers individual shadow modes and selected active combinations. Exercise the mixed settings in the stage table on the test Worker. [CI matrix](../../.github/workflows/ci.yml)

For a signed-event rehearsal, start the GitHub simulator as described in the local guide, then run `RYSTIC_PORT=8080 E2E_SCRIPTED_MODEL=1 pnpm e2e rystic-setter-watch` with its actual port. The repository, Feishu and the model are simulated. This case verifies a watch and redelivery of a PR-open event. [Local e2e setup](../local-runtime-e2e.zh-CN.md)

### Watch → review → approve → stop

Connect a dedicated test Feishu app and group, a GitHub App installed on a disposable repository, and the test Worker's model endpoint. Follow the local guide for authenticated callbacks and webhook delivery. The Worker can be local. Feishu, GitHub, the model and the approval interaction are real in this drill.

1. In the group, ask to watch PR reviews. Use a test PR opened by someone other than the person who will approve the vote. Submit a substantive review, then redeliver that signed event. Wait through the watch's configured delivery window and verify one update in the intended group.
2. Separately request an approval-required review vote on that PR's current head. Check that a different participant cannot approve it. The original requester approves the specific proposal by its personal approval route. Read back one vote on the expected revision.
3. Let notifications for the approved vote settle. Stop the watch in the group, submit another review, and verify the stopped watch produces no new notification after its delivery window.

### Review and CI playbooks

Once the test Worker contains the live wiring, run `stage "$LIVE" dispatch off` on that isolated Worker to begin this drill. Select each bundled playbook, inspect its preview (revision, repository, destination, tools and limits), and confirm as the eligible setter.

1. For PR review, submit feedback on the current head and verify the summary in the chosen group.
2. For CI, fail a test check on the current head. Verify that the chosen destination receives one report naming the check and revision. Redeliver the failure and verify the report count stays at one and the PR head stays unchanged. The first chat-created CI workflow reports failures only. Repair requires a future host implementation of `preparedRepair` before the workflow can offer `commit.signed`.
3. Stop the workflows and repeat an event. Keep redacted delivery counts, approval and GitHub readback for each case. [Bundled playbooks](../../src/connectors/github/workflow-playbooks.ts) · [Repository CI configuration](../ci-followup.md)

**Hold production dispatch** until the candidate includes Step 4's chat, verified event, wake and delivery wiring and both live playbooks pass in test. A fixture pass or a quiet log cannot establish that. Never deploy from a dirty checkout, mix deployment targets during a rollback, or bypass the approval owner to make a drill pass.

From Settings, open GitHub to check capabilities for an owner/repository. A verified connector agent admin also sees the members' authorizations tab. My authorizations shows the signed-in holder's records. Inspect the affected timers and workflows before confirming a local revocation. A pending receipt means that acknowledgements are still outstanding.
