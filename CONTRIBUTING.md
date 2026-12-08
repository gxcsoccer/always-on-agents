# Contributing

**English** | [简体中文](CONTRIBUTING.zh-CN.md)

Thank you for considering a contribution. This project is small and its most important property is that the rules about who may approve what cannot be talked around. Changes are welcome; changes that touch those rules get the closest reading.

## Getting set up

```bash
pnpm install
pnpm check          # styles, typecheck, then console + Workers suites
pnpm check:console  # fast path for console/design-only changes
```

The suite runs inside the Workers runtime with the model and the sandbox container replaced by stand-ins, so it needs no Docker, keys or network. To run the agent locally you also need a Docker-compatible runtime and a model API key; see the [README](README.md).

### Optional local test cache

With Node 22 (22.18+), 24 (24.11+), or 26 and newer, `pnpm tasks workers-test`, `pnpm tasks console-test`, and `pnpm tasks ci-test` run the Workers, console, or combined test suites and cache successful results. The first invocation downloads the pinned Vite+ task runner. Use `pnpm --silent tasks --dry-run --json workers-test` (or `console-test` / `ci-test`) to inspect the cache decision, or `pnpm test:workers` / `pnpm test` for a fresh run. `workers-test` ignores console-only UI and design edits except the modules imported at runtime by root `src/` or `test/`, and keys on `CONNECTOR_DECLARATIONS`, `TEAM_WORKFLOWS`, and `RUN_OUTCOMES`. Type checking remains part of `pnpm check` and `pnpm check:console`.

### CI tiers and rollout combinations

GitHub Actions cancels superseded PR runs and superseded pushes on non-`main` branches (`concurrency`), while keeping `main`, `merge_group`, and manual `workflow_dispatch` runs queued (`merge_group` is wired so GitHub Merge Queue works automatically if the repository moves to a GitHub Organization, where native Merge Queue is available). A fast `changes` job classifies each run (`.github/ci/classify-changes.mjs`):

- **Docs-only PRs** skip both `static-and-console` and Workers suites.
- **Console/design-only PRs** (not touching console modules imported at runtime by root `src/` or `test/`) run `static-and-console` only and skip Workers suites.
- **Ordinary Workers PRs** run `static-and-console` once, the default-off `check` Workers job, and the two core rollout combinations (`run-outcomes-shadow` and `run-outcomes`).
- **Full matrix runs** — every push to `github-integration` or `main`, `merge_group`, manual `workflow_dispatch`, PRs labeled `full-matrix`, and PRs touching flag, rollout, workflow, or CI wiring — run `static-and-console`, default-off `check`, and all 12 switch combinations defined in `MATRIX_COMBINATIONS` in `.github/ci/classify-changes.mjs`.

The `check` job records the predicted `workers-test` cache status in its summary and executes the Workers suite fresh each time. Failed cases include a local reproduction command with the exact flags, for example `CONNECTOR_DECLARATIONS=github-read,github-write pnpm test:workers` (or `pnpm check` to include styles and typecheck). Each connector job fails on an unexpected shadow mismatch.

A deployment may only turn on a combination of `CONNECTOR_DECLARATIONS`, `TEAM_WORKFLOWS` and `RUN_OUTCOMES` that has its own CI job. Each switch can pass on its own and still fail in combination with the others. If a rollout needs a combination that CI doesn't run, add it to `MATRIX_COMBINATIONS` in `.github/ci/classify-changes.mjs` first, and say which deployed combination it matches.

A pull request's checks only cover the base it was built on. Pushes to the integration branch run the full CI matrix too. After merging pull requests there, wait for the run on the new tip to complete green before the next merge. Otherwise, before merging, confirm that the pull request's base is the current tip. A deploy candidate is always a tip whose full-matrix run on that exact commit has completed green, verified through the API.

### Timing Workers tests

Set `AOA_TEST_TIMINGS` to a JSON report path to record Vitest's wall time for each test. The shared Brain alarm helper and the GitHub and Feishu history fixtures also log start and end timestamps for their alarm and storage RPCs. These spans include the round trip to the object. Both clocks are milliseconds. For example, this prints the 20 slowest cases from a fresh three-worker run.

```sh
CI=true VITEST_MAX_WORKERS=3 CONNECTOR_DECLARATIONS=github-read-shadow AOA_TEST_TIMINGS=/tmp/aoa-tests.json pnpm check > /tmp/aoa-tests.log 2>&1
jq -r '[.testResults[] | .assertionResults[] | select(.duration != null)] | sort_by(-.duration)[:20][] | [.duration, .fullName] | @tsv' /tmp/aoa-tests.json
```

### Rehearsing an upgrade and rollback

From a checkout with the locked dependencies installed, fetch both revisions and run:

```sh
git fetch origin main github-integration
node e2e/upgrade-drill.mjs origin/main origin/github-integration
```

The drill boots the old Worker, the candidate and the old Worker again over the same temporary SQLite storage. Pass two commit SHAs to repeat a particular comparison. All three processes use this checkout’s Wrangler and dependencies. Feishu, GitHub and the model run as local stand-ins. The fixture seeds legacy reminder and task records in SQL and drives the production alarm handlers at each cutover. It checks delivery counts, receipts, outstanding work and a fresh write after rollback. When an upgrade suppresses the old answer to a finished one-shot reminder, the original group should receive one short explanation. If delivery was already attempted and the outcome is unknown, the notice says so and invites the group to ask again. A missing explanation for a withheld answer prints `FINDING` and exits 1 after the rollback checks. Other failed assertions stop the run at the affected step.

## Before you open a pull request

- `pnpm check` passes and exits with status 0 (or `pnpm check:console` for console/design-only changes that do not touch modules imported by root `test/`). A run in which every test passes can still fail (an unhandled error does that); look at the exit status, not only the count.
- New behaviour has a test. For anything that decides whether an action is allowed, test the refusals as well as the approvals.
- The documentation says what the code now does. English and Chinese versions are kept side by side (`*.md` and `*.zh-CN.md`); please update both, or say in the pull request which one you could not.

When a connector package's host-side adapter or its approval owner changes, refresh its reviewed source digest with
`node .github/ci/github-adapter-digest.mjs --write`. Run it again after resolving a merge that touches these sources.
Include the generated digest in the same change. `pnpm typecheck` verifies it.

## How the code is written

- **Comments say why, not what.** Most functions here carry a sentence about the decision behind them. Keep that up, especially where the reason is a failure someone once observed.
- **Authorization is decided by code, on the principal of an event.** Code decides who may answer, binds the answer to one frozen question, and decides what action follows. Approvals are natural replies, so a model may read that person's own reply to that question, but only to classify it into a fixed set of outcomes (for example approve, decline, unclear). An unclear or uncertain reading fails closed. The model never chooses the principal, the question, the action or its scope, and text from anyone else never counts. See `readDecision` and `interpretReply`.
- **Nothing is trusted because of where it claims to come from.** A connector verifies a request before believing any field in it. What a sandboxed worker says about itself is information, not fact.
- **Every side effect of a tool is idempotent**, keyed by the tool call id, because a run can be re-entered after a crash.
- **Logs and status carry fixed words and numbers**, not text that came from outside.
- No new runtime dependencies without a reason given in the pull request.

## Things that only show against real services

Tests replace the network. Some faults have appeared only on a deployment, for example an option the Workers `fetch` does not accept, or a WebSocket frame arriving in a different form. If your change touches a connector, the outbound proxy or the sandbox, say in the pull request whether you were able to try it against the real thing.

## Console interaction changes

Run `pnpm console:verify-controls` with Ego Lite and its Chromium browser available locally. The check builds the console, serves a local sample workspace and exercises control states in light and dark themes at desktop and phone widths. The headless Workers CI runner does not install Ego Lite. Record the commit, command and exit status in the PR alongside `pnpm check:console` (or `pnpm check`). Use the sample workspace for screenshots.

## Reporting bugs and proposing changes

Open an issue. For a bug, the most useful report says what you did, what you expected and what happened, with the scope's state from `GET /v1/admin/scopes/:scope` if you have it (check it for anything private first).

Security problems should not go in a public issue; see [SECURITY.md](SECURITY.md).

## License

By contributing you agree that your contribution is licensed under the [MIT License](LICENSE).
